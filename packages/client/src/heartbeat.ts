import type { Socket } from "node:net";
import WebSocket from "ws";

/** Keep both sides alive while a large inbound frame delays Ping and Pong. */
export function startHeartbeat(
  socket: WebSocket,
  stream?: Pick<Socket, "bytesRead">,
) {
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

  if (!stream) return;
  let previous = stream.bytesRead;
  const progress = setInterval(() => {
    const current = stream.bytesRead;
    const received = current - previous;
    previous = current;
    if (received < 4096 || socket.readyState !== WebSocket.OPEN) return;
    alive = true;
    // The peer can receive this Pong before its queued Ping reaches us.
    socket.pong();
  }, 4000);
  progress.unref();
  socket.once("close", () => clearInterval(progress));
}
