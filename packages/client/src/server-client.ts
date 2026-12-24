import { randomUUID } from "node:crypto";
import {
  JSONRPCClient,
  JSONRPCServer,
  JSONRPCServerAndClient,
} from "json-rpc-2.0";
import WebSocket from "ws";
import {
  assertEndpoint,
  DeviceInboundBudget,
  DeviceTransport,
  DEVICE_TRANSPORT_LIMITS,
  DockError,
  id,
  type DeviceNodeSummary,
  type DeviceMethod,
  type OutputRead,
  type OutputReadResult,
  type DeviceRequestArgs,
  type DeviceRequestResult,
  type DeviceExecutionCallback,
  type DeviceExecutionCallbackResult,
} from "@harness-dock/protocol";
import { startHeartbeat } from "./heartbeat.ts";
import { LocalPath } from "./lan.ts";
import type { DeviceRequestHandler } from "./device-controller.ts";
import {
  nodeSummary,
  record,
  rpcTimeout,
  SERVER_CALLBACK_METHOD,
  SERVER_COMPRESSION,
  SERVER_DEVICE_METHODS,
  SERVER_MAX_NODES,
  SERVER_PROTOCOL_HEADER,
  SERVER_PROTOCOL_VERSION,
} from "./server-protocol.ts";

import {
  sessionCertificate,
  hardwareIdentity,
  type HardwareIdentity,
} from "@harness-dock/protocol/hardware";
export interface ServerClientOptions {
  endpoint: string;
  clientId: string;
  token?: string;
  identity?: HardwareIdentity;
  ca?: string;
  connectTimeoutMs?: number;
  /** Set false to keep all device traffic on the server connection. */
  lan?: boolean;
}
interface Connection {
  socket: WebSocket;
  rpc: JSONRPCServerAndClient;
  transport: DeviceTransport;
  serverId?: string;
  sequence: number;
}
export type ExecutionCallbackHandler<TResult = DeviceExecutionCallbackResult> =
  (
    params: DeviceExecutionCallback,
    context: Parameters<DeviceRequestHandler>[1],
  ) => TResult | Promise<TResult>;

/** Keep endpoint, certificate text and server response bodies out of application diagnostics. */
function connectionFailure(error: Error): DockError {
  const code = (error as NodeJS.ErrnoException).code ?? "";
  if (
    code.startsWith("ERR_TLS_") ||
    [
      "DEPTH_ZERO_SELF_SIGNED_CERT",
      "SELF_SIGNED_CERT_IN_CHAIN",
      "CERT_HAS_EXPIRED",
      "CERT_NOT_YET_VALID",
      "CERT_REVOKED",
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    ].includes(code)
  )
    return new DockError("server_tls_rejected");
  if (/^Unexpected server response: \d{3}$/.test(error.message))
    return new DockError("server_handshake_rejected");
  if (["ENOTFOUND", "EAI_AGAIN"].includes(code))
    return new DockError("server_dns_failed");
  if (code === "ECONNREFUSED")
    return new DockError("server_connection_refused");
  if (
    code === "ETIMEDOUT" ||
    error.message === "Opening handshake has timed out"
  )
    return new DockError("server_connection_timeout");
  return new DockError("server_transport_failed");
}

/** A remote node is a stable identity; neither reconnection nor a status event dispatches work. */
export class ServerPeer {
  private state: DeviceNodeSummary;
  private readonly handlers = new Map<string, DeviceRequestHandler>();
  constructor(
    readonly nodeId: string,
    private readonly owner: ServerClient,
  ) {
    this.state = { nodeId, connected: false };
  }
  get label(): string | undefined {
    return this.state.label;
  }
  get connected(): boolean {
    return this.state.connected && this.owner.connected;
  }
  get daemonId(): string | undefined {
    return this.state.daemonId;
  }
  get route(): "lan" | "relay" | undefined {
    if (!this.connected) return;
    return this.owner.isDirect(this) ? "lan" : "relay";
  }
  summary(): DeviceNodeSummary {
    return { ...this.state, connected: this.connected };
  }
  request<R extends OutputRead>(
    method: "collect",
    params: { runId: string } & R,
    timeoutMs?: number,
  ): Promise<OutputReadResult<R>>;
  request<M extends DeviceMethod>(
    method: M,
    ...args: DeviceRequestArgs<M>
  ): Promise<DeviceRequestResult<M>>;
  /** Compatibility for callers that explicitly supply their own response type. */
  request<T = never>(
    method: [T] extends [never] ? never : string,
    params?: object,
    timeoutMs?: number,
  ): Promise<T>;
  request<T>(
    method: string,
    params: object = {},
    timeoutMs = 30_000,
  ): Promise<T> {
    return this.owner.request<T>(this, method, params, timeoutMs);
  }
  onRequest(method: string, handler: DeviceRequestHandler): () => void {
    if (method !== SERVER_CALLBACK_METHOD)
      throw new DockError("unsupported_callback");
    if (this.handlers.has(method))
      throw new DockError("device_handler_already_registered");
    this.handlers.set(method, handler);
    return () => {
      if (this.handlers.get(method) === handler) this.handlers.delete(method);
    };
  }
  /** Typed entrypoint without changing the existing transport handler contract. */
  onExecutionCallback(handler: ExecutionCallbackHandler<unknown>): () => void {
    return this.onRequest(
      SERVER_CALLBACK_METHOD,
      handler as DeviceRequestHandler,
    );
  }
  /** Transport hooks, not execution APIs. */
  update(summary: DeviceNodeSummary): void {
    this.state = summary;
  }
  async callback(
    method: string,
    params: unknown,
    daemonId: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    signal.throwIfAborted();
    if (!this.connected || this.daemonId !== daemonId)
      throw new DockError("device_connection_expired");
    const handler = this.handlers.get(method);
    if (!handler) throw new DockError("device_callback_unavailable");
    return await handler(params, { nodeId: this.nodeId, daemonId, signal });
  }
}

/** Outbound SDK for the standalone server. Secrets and node grants stay out of its snapshots. */
export class ServerClient {
  private readonly nodes = new Map<string, ServerPeer>();
  private readonly local = new Map<ServerPeer, LocalPath>();
  isDirect(node: ServerPeer) {
    return this.local.get(node)?.peer.connected === true;
  }
  private readonly listeners = new Set<(node: DeviceNodeSummary) => void>();
  private readonly inbound = new DeviceInboundBudget();
  private readonly callbacks = new Map<
    string,
    { nodeId: string; controller: AbortController }
  >();
  private connection?: Connection;
  private retry?: NodeJS.Timeout;
  private closed = false;
  private attempts = 0;
  private lastConnectionError?: DockError;
  private resolveReady!: () => void;
  private rejectReady!: (error: unknown) => void;
  private readonly initialTimer: NodeJS.Timeout;
  readonly ready: Promise<void>;
  constructor(private readonly options: ServerClientOptions) {
    assertEndpoint(options.endpoint);
    id.parse(options.clientId);
    if (options.identity !== undefined) {
      const identity = hardwareIdentity.parse(options.identity);
      if (
        options.token !== undefined ||
        !options.endpoint.startsWith("wss://") ||
        new URL(options.endpoint.replace(/^wss:/, "https:")).origin !==
          identity.origin
      )
        throw new DockError("invalid_application_identity");
    } else if (typeof options.token !== "string" || options.token.length < 32)
      throw new DockError("weak_token");
    const timeout = options.connectTimeoutMs ?? 20_000;
    rpcTimeout(timeout);
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.initialTimer = setTimeout(() => {
      this.rejectReady(
        this.lastConnectionError ?? new DockError("server_connection_timeout"),
      );
      void this.close();
    }, timeout);
    this.connect();
  }
  get connected(): boolean {
    return Boolean(
      this.connection?.serverId &&
      this.connection.socket.readyState === WebSocket.OPEN,
    );
  }
  /** Sanitized latest connection failure; cleared after an authenticated server snapshot. */
  get connectionError(): string | undefined {
    return this.lastConnectionError?.kind;
  }
  listNodes(): DeviceNodeSummary[] {
    return [...this.nodes.values()].map((node) => node.summary());
  }
  node(nodeId: string): ServerPeer | undefined {
    return this.nodes.get(nodeId);
  }
  onConnection(listener: (node: DeviceNodeSummary) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private changed(node: ServerPeer): void {
    for (const listener of this.listeners) {
      try {
        listener(node.summary());
      } catch {
        /* Consumers own their callback failures. */
      }
    }
  }
  private update(summary: DeviceNodeSummary): void {
    let node = this.nodes.get(summary.nodeId);
    if (!node) {
      node = new ServerPeer(summary.nodeId, this);
      this.nodes.set(summary.nodeId, node);
    }
    if (!summary.connected || node.daemonId !== summary.daemonId) {
      this.local.get(node)?.close();
      this.local.delete(node);
      for (const callback of this.callbacks.values())
        if (callback.nodeId === summary.nodeId)
          callback.controller.abort(new DockError("device_connection_expired"));
    }
    node.update(summary);
    this.changed(node);
  }
  private connect(): void {
    if (this.closed) return;
    const { identity, clientId, endpoint, ca } = this.options;
    if (!identity) return this.open();
    void sessionCertificate(clientId, endpoint, identity, ca, "application")
      .then((tls) => {
        if (!this.closed) this.open(tls);
      })
      .catch(() => {
        if (this.closed) return;
        this.lastConnectionError = new DockError(
          "application_certificate_unavailable",
        );
        this.reconnect();
      });
  }
  private reconnect() {
    if (!this.closed)
      this.retry = setTimeout(
        () => this.connect(),
        Math.min(250 * 2 ** Math.min(this.attempts++, 5), 5000),
      );
  }
  private open(tls?: Awaited<ReturnType<typeof sessionCertificate>>): void {
    const socket = new WebSocket(this.options.endpoint, {
      ...tls,
      headers: {
        ...(tls ? {} : { authorization: `Bearer ${this.options.token}` }),
        "x-dock-client": this.options.clientId,
        [SERVER_PROTOCOL_HEADER]: String(SERVER_PROTOCOL_VERSION),
      },
      ca: this.options.ca,
      rejectUnauthorized: true,
      handshakeTimeout: 10_000,
      maxPayload: DEVICE_TRANSPORT_LIMITS.messageBytes,
      perMessageDeflate: SERVER_COMPRESSION,
    });
    const transport = new DeviceTransport(socket, this.inbound);
    const server = new JSONRPCServer({ errorListener: () => {} });
    server.mapErrorToJSONRPCErrorResponse = (requestId, error: unknown) => ({
      jsonrpc: "2.0",
      id: requestId,
      error: {
        code: -32000,
        message:
          error instanceof DockError ? error.kind : "device_callback_failed",
      },
    });
    const client = new JSONRPCClient(
      (payload) => transport.send(payload),
      randomUUID,
    );
    const rpc = new JSONRPCServerAndClient(server, client, {
      errorListener: () => {},
    });
    transport.signal.addEventListener(
      "abort",
      () => {
        rpc.rejectAllPendingRequests(
          "server_disconnected: mutation outcome may be unknown; no automatic replay",
        );
      },
      { once: true },
    );
    const connection: Connection = {
      socket,
      rpc,
      transport,
      sequence: -1,
    };
    socket.once("upgrade", ({ socket: stream }) =>
      startHeartbeat(socket, stream),
    );
    this.connection = connection;
    server.addMethod("server.snapshot", (params) => {
      const snapshot = record(params);
      if (
        connection.serverId ||
        !Array.isArray(snapshot.nodes) ||
        snapshot.nodes.length > SERVER_MAX_NODES ||
        !Number.isSafeInteger(snapshot.sequence) ||
        (snapshot.sequence as number) < 0
      )
        throw new DockError("invalid_server_snapshot");
      const summaries = snapshot.nodes.map(nodeSummary);
      if (
        new Set(summaries.map((node) => node.nodeId)).size !== summaries.length
      )
        throw new DockError("duplicate_node");
      connection.serverId = id.parse(snapshot.serverId);
      connection.sequence = snapshot.sequence as number;
      for (const old of this.nodes.values())
        if (!summaries.some((node) => node.nodeId === old.nodeId)) {
          this.update({ ...old.summary(), connected: false });
          this.nodes.delete(old.nodeId);
        }
      for (const node of summaries) this.update(node);
      this.attempts = 0;
      this.lastConnectionError = undefined;
      clearTimeout(this.initialTimer);
      this.resolveReady();
    });
    server.addMethod("server.node", (params) => {
      const change = record(params);
      if (
        !connection.serverId ||
        change.serverId !== connection.serverId ||
        !Number.isSafeInteger(change.sequence) ||
        (change.sequence as number) <= connection.sequence
      )
        throw new DockError("invalid_node_sequence");
      const summary = nodeSummary(change.node);
      if (!this.nodes.has(summary.nodeId))
        throw new DockError("ungranted_node");
      connection.sequence = change.sequence as number;
      this.update(summary);
    });
    server.addMethod("server.callback", async (params) => {
      const call = record(params);
      const nodeId = id.parse(call.nodeId),
        daemonId = id.parse(call.daemonId),
        callbackId = id.parse(call.callbackId);
      if (
        call.method !== SERVER_CALLBACK_METHOD ||
        this.callbacks.has(callbackId)
      )
        throw new DockError("invalid_callback");
      const node = this.nodes.get(nodeId);
      if (!node) throw new DockError("ungranted_node");
      const controller = new AbortController();
      this.callbacks.set(callbackId, { nodeId, controller });
      try {
        const signal = AbortSignal.any([transport.signal, controller.signal]);
        const result = await node.callback(
          call.method,
          call.params,
          daemonId,
          signal,
        );
        signal.throwIfAborted();
        return result;
      } finally {
        this.callbacks.delete(callbackId);
      }
    });
    server.addMethod("server.callbackCancelled", (params) => {
      const call = record(params);
      this.callbacks
        .get(id.parse(call.callbackId))
        ?.controller.abort(new DockError("device_callback_expired"));
    });
    socket.on("message", (data) => {
      void transport
        .receive(data.toString(), (message) => rpc.receiveAndSend(message))
        .catch(() => socket.terminate());
    });
    socket.on("error", (error) => {
      if (this.connection !== connection || this.closed) return;
      this.lastConnectionError = connectionFailure(error);
      if (
        !connection.serverId &&
        ["server_tls_rejected", "server_handshake_rejected"].includes(
          this.lastConnectionError.kind,
        )
      ) {
        this.rejectReady(this.lastConnectionError);
        void this.close();
      }
    });
    socket.on("close", () => {
      transport.close(new DockError("server_disconnected"));
      rpc.rejectAllPendingRequests(
        "server_disconnected: mutation outcome may be unknown; no automatic replay",
      );
      if (this.connection !== connection) return;
      this.connection = undefined;
      for (const node of this.nodes.values())
        this.update({ ...node.summary(), connected: false });
      this.reconnect();
    });
  }
  async request<T>(
    node: ServerPeer,
    method: string,
    params: object,
    timeoutMs: number,
  ): Promise<T> {
    const connection = this.connection;
    if (this.nodes.get(node.nodeId) !== node || !node.connected || !connection)
      throw new DockError("device_disconnected");
    if (!SERVER_DEVICE_METHODS.has(method))
      throw new DockError("unsupported_device_method");
    record(params);
    rpcTimeout(timeoutMs);
    const daemonId = node.daemonId;
    const current = () =>
      this.connection === connection &&
      node.connected &&
      node.daemonId === daemonId &&
      this.nodes.get(node.nodeId) === node;
    const relay = (name: string, payload: object, timeout: number) =>
      connection.transport.request(() =>
        connection.rpc.timeout(timeout + 1_000).request("node.request", {
          nodeId: node.nodeId,
          daemonId,
          method: name,
          params: payload,
          timeoutMs: timeout,
        }),
      );
    const path = this.local.get(node);
    if (path?.peer.connected) {
      try {
        return (await path.peer.request<unknown>(
          method,
          params,
          timeoutMs,
        )) as T;
      } catch (error) {
        // Only repeat pure reads after a transport loss. In particular execute,
        // prepare, steer and approval decisions can have an unknown outcome.
        if (
          path.peer.connected ||
          !current() ||
          !["getExecution", "events", "collect"].includes(method)
        )
          throw error;
        return (await relay(method, params, timeoutMs)) as T;
      }
    }
    const probe =
      this.options.lan !== false &&
      daemonId &&
      (!path || path.canProbe) &&
      (method === "inventory" ||
        (method === "collect" && record(params).mode === "manifest"));
    const result = await relay(
      method,
      probe ? { ...params, dockLanProbe: 1 } : params,
      timeoutMs,
    );
    if (
      !probe ||
      !daemonId ||
      !result ||
      typeof result !== "object" ||
      !("dockLanV1" in result)
    )
      return result as T;
    const { dockLanV1, ...value } = result;
    if (current()) {
      const local =
        this.local.get(node) ??
        new LocalPath(node.nodeId, (data, ctx) =>
          node.callback(SERVER_CALLBACK_METHOD, data, ctx.daemonId, ctx.signal),
        );
      this.local.set(node, local);
      await local.upgrade(daemonId, dockLanV1, (dockLanOffer) =>
        relay("inventory", { dockLanOffer }, 2000),
      );
    }
    return value as T;
  }
  /** Drop observation transport only. Reconnection does not repeat requests or decisions. */
  disconnect(): void {
    this.connection?.socket.terminate();
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.retry);
    clearTimeout(this.initialTimer);
    this.rejectReady(new DockError("server_client_closed"));
    const socket = this.connection?.socket;
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        socket.once("close", resolve);
        socket.terminate();
      });
    }
    this.listeners.clear();
  }
}
