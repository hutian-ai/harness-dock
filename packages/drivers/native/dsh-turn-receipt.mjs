// DSH ACP maps several different native outcomes to end_turn. Preserve the
// identity of a successful, committed assistant message without copying text.
import { createHash, randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export const name = "harness-dock-turn-receipt";

export function apply(ctx, config) {
  const candidates = new WeakMap();
  ctx.on("session/event", (session, event) => {
    const { type, data } = event;
    if (type === "assistant/message") {
      const message = data.message;
      if (
        !data.interrupted &&
        message.role === "assistant" &&
        message.content.some(
          (block) => block.type === "text" && block.text.trim(),
        ) &&
        message.content.every(
          (block) => block.type === "text" || block.type === "reasoning",
        )
      ) {
        candidates.set(session, { turn: data.turn, id: message.id });
      } else candidates.delete(session);
    } else if (
      type === "turn/start" ||
      type === "tool/call" ||
      type === "tool/result"
    ) {
      candidates.delete(session);
    } else if (type === "turn/end") {
      const last = candidates.get(session);
      candidates.delete(session);
      if (!last || last.turn !== data.turn || data.reason?.kind !== "completed")
        return;
      const key = createHash("sha256").update(session.header.id).digest("hex");
      const file = join(config.directory, key + ".final");
      const temp = file + "." + randomUUID() + ".tmp";
      try {
        writeFileSync(temp, last.id, { flag: "wx", mode: 0o600 });
        renameSync(temp, file);
      } catch {
        ctx.logger.warn("Could not record the DSH final message identifier");
      }
    }
  });
}
