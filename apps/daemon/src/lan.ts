import { TLSSocket } from "node:tls";
import WebSocket from "ws";
import {
  JSONRPCClient,
  JSONRPCServerAndClient,
  type JSONRPCServer,
} from "json-rpc-2.0";
import {
  DeviceInboundBudget,
  DeviceTransport,
  lanAddresses,
  lanPair,
  type LanOffer,
} from "@harness-dock/protocol";

/** A LAN channel is subordinate to one authenticated daemon connection. */
export class DeviceLan {
  private active?: {
    socket: WebSocket;
    client: JSONRPCClient;
    transport: DeviceTransport;
  };
  private pending?: WebSocket;
  constructor(
    private readonly nodeId: string,
    private readonly daemonId: string,
    private readonly inbound: DeviceInboundBudget,
    private readonly server: JSONRPCServer,
    private readonly lifetime: AbortSignal,
  ) {
    lifetime.addEventListener(
      "abort",
      () => {
        this.pending?.terminate();
        this.active?.transport.close();
      },
      { once: true },
    );
  }

  advertise(value: unknown, probe: unknown) {
    if (
      probe !== 1 ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    )
      return value;
    try {
      return { ...value, dockLanV1: lanAddresses() };
    } catch {
      return value;
    }
  }

  callback(method: string, params: unknown, timeout: number) {
    const path = this.active;
    if (path?.socket.readyState !== WebSocket.OPEN || this.lifetime.aborted)
      return;
    return path.transport.request(() =>
      path.client.timeout(timeout).request(method, params),
    );
  }

  async accept(offer: LanOffer): Promise<boolean> {
    try {
      if (
        this.lifetime.aborted ||
        this.pending ||
        this.active?.socket.readyState === WebSocket.OPEN ||
        offer?.version !== 1 ||
        offer.nodeId !== this.nodeId ||
        offer.daemonId !== this.daemonId ||
        typeof offer.key !== "string" ||
        !/^[0-9a-f]{64}$/.test(offer.key) ||
        !Number.isInteger(offer.port) ||
        offer.port < 1024 ||
        offer.port > 65535 ||
        typeof offer.device !== "string" ||
        !lanPair([offer.host], offer.device)
      )
        return false;
      const options = {
        localAddress: offer.device,
        family: 4,
        minVersion: "TLSv1.3" as const,
        ca: [],
        rejectUnauthorized: true,
        ciphers: "TLS_AES_128_GCM_SHA256",
        pskCallback: () => ({
          identity: "dock-lan-v1",
          psk: Buffer.from(offer.key, "hex"),
        }),
        handshakeTimeout: 1200,
        perMessageDeflate: false,
        maxPayload: this.inbound.limits.messageBytes,
      };
      const socket = new WebSocket(
        `wss://${offer.host}:${offer.port}/`,
        options,
      );
      this.pending = socket;
      const transport = new DeviceTransport(socket, this.inbound);
      const client = new JSONRPCClient((message) => transport.send(message));
      const rpc = new JSONRPCServerAndClient(this.server, client, {
        errorListener: () => {},
      });
      transport.signal.addEventListener(
        "abort",
        () => rpc.rejectAllPendingRequests("device_disconnected"),
        { once: true },
      );
      socket.on("error", () => socket.terminate());
      socket.once("upgrade", ({ socket: tls }) => {
        // An external TLS 1.3 PSK appears as a reused session. No certificate fallback.
        if (
          !(tls instanceof TLSSocket) ||
          !tls.authorized ||
          !tls.isSessionReused()
        )
          socket.terminate();
      });
      return await new Promise<boolean>((resolve) => {
        socket.once("close", () => {
          transport.close();
          if (this.pending === socket) this.pending = undefined;
          if (this.active?.socket === socket) this.active = undefined;
          resolve(false);
        });
        socket.once("open", () => {
          if (this.lifetime.aborted || this.pending !== socket)
            return socket.terminate();
          this.pending = undefined;
          this.active = { socket, client, transport };
          // The relay can remain healthy after either LAN interface disappears.
          // Drop a half-open socket so subsequent callbacks return to the relay.
          let alive = true;
          socket.on("pong", () => {
            alive = true;
          });
          const heartbeat = setInterval(() => {
            if (socket.readyState !== WebSocket.OPEN) return;
            if (!alive) return socket.terminate();
            alive = false;
            socket.ping();
          }, 10_000);
          heartbeat.unref();
          socket.once("close", () => clearInterval(heartbeat));
          socket.on("message", (data) => {
            alive = true;
            if (this.active?.socket !== socket || this.lifetime.aborted)
              return socket.terminate();
            void transport
              .receive(data.toString(), (message) =>
                rpc.receiveAndSend(message),
              )
              .catch(() => socket.terminate());
          });
          resolve(true);
        });
      });
    } catch {
      return false;
    }
  }
}
