import { randomBytes } from "node:crypto";
import { createServer } from "node:https";
import { TLSSocket } from "node:tls";
import { WebSocketServer } from "ws";
import {
  DEVICE_TRANSPORT_LIMITS,
  lanPair,
  type LanOffer,
} from "@harness-dock/protocol";
import { DevicePeer, type DeviceRequestHandler } from "./device-controller.ts";
import { SERVER_CALLBACK_METHOD } from "./server-protocol.ts";

/** Single-use rendezvous. The listener disappears on upgrade or expiry. Only
 * an existing node grant may deliver the key, and its lifetime bounds the peer. */
export class LocalPath {
  readonly peer: DevicePeer;
  private opening?: AbortController;
  private nextProbe = 0;
  constructor(nodeId: string, callback: DeviceRequestHandler) {
    this.peer = new DevicePeer(nodeId);
    this.peer.onRequest(SERVER_CALLBACK_METHOD, callback);
  }

  get canProbe() {
    return (
      !this.peer.connected && !this.opening && Date.now() >= this.nextProbe
    );
  }

  close() {
    this.opening?.abort();
    this.peer.disconnect();
    this.nextProbe = 0;
  }

  async upgrade(
    daemonId: string,
    candidates: unknown,
    offer: (params: LanOffer) => Promise<unknown>,
  ) {
    if (!this.canProbe) return;
    this.nextProbe = Date.now() + 30_000;
    const opening = new AbortController();
    this.opening = opening;
    try {
      const pair = lanPair(candidates);
      if (!pair) return;
      const key = randomBytes(32);
      const listener = createServer(
        {
          minVersion: "TLSv1.3",
          ciphers: "TLS_AES_128_GCM_SHA256",
          handshakeTimeout: 1200,
          pskCallback: (socket, identity) =>
            identity === "dock-lan-v1" && socket.remoteAddress === pair.remote
              ? key
              : null,
        },
        (_, res) => res.writeHead(404).end(),
      );
      listener.maxConnections = 4;
      const upgrades = new WebSocketServer({
        noServer: true,
        clientTracking: false,
        perMessageDeflate: false,
        maxPayload: DEVICE_TRANSPORT_LIMITS.messageBytes,
      });
      await new Promise<void>((resolve) => {
        let done = false;
        const expire = setTimeout(finish, 2000);
        function finish() {
          if (done) return;
          done = true;
          clearTimeout(expire);
          listener.close();
          listener.closeAllConnections();
          upgrades.close();
          resolve();
        }
        opening.signal.addEventListener("abort", finish, { once: true });
        listener.on("error", finish);
        listener.on("upgrade", (req, socket, head) => {
          if (
            done ||
            req.url !== "/" ||
            req.headers.origin !== undefined ||
            !(socket instanceof TLSSocket) ||
            !socket.isSessionReused() ||
            socket.remoteAddress !== pair.remote
          )
            return socket.destroy();
          upgrades.handleUpgrade(req, socket, head, (ws) => {
            if (done || !this.peer.attach(ws, daemonId, () => {}, req.socket))
              ws.terminate();
            finish();
          });
        });
        listener.listen(
          { host: pair.local, port: 0, signal: opening.signal },
          () => {
            const address = listener.address();
            if (done || !address || typeof address === "string")
              return finish();
            void offer({
              version: 1,
              nodeId: this.peer.nodeId,
              daemonId,
              device: pair.remote,
              host: pair.local,
              port: address.port,
              key: key.toString("hex"),
            }).then((ok) => {
              if (ok !== true) finish();
            }, finish);
          },
        );
      });
    } catch {
      // Unsupported transports and interface changes leave the relay untouched.
    } finally {
      if (this.opening === opening) this.opening = undefined;
    }
  }
}
