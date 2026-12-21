import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AcpEvidence } from "./acp-session-host.ts";
import type { ZcodeHostEnvironment } from "./zcode.ts";
import {
  MAX_ANSWER_BYTES,
  MAX_EVIDENCE_BYTES,
  readBoundedText,
} from "./output-limits.ts";

export interface RecoveryAnchor {
  createdAt?: number;
  hostRestarted?: boolean;
  messageId?: string;
}

// No session/load, prompt, tools or session-wide "last answer" lookup.
// Older runs have an ACP message id in the device journal, newer runs also
// checkpoint it before forwarding chunks. Unsupported native layouts fail closed.
export async function reconcileZcode(
  env: ZcodeHostEnvironment,
  runId: string,
  signal: AbortSignal,
  anchor: RecoveryAnchor = {},
): Promise<AcpEvidence | null> {
  signal.throwIfAborted();
  const file = join(
    env.stateDir,
    "runs",
    createHash("sha256").update(runId).digest("hex") + ".json",
  );
  try {
    const saved: AcpEvidence = JSON.parse(
      await readBoundedText(file, MAX_EVIDENCE_BYTES),
    );
    if (saved.runId !== runId || !saved.sessionId) return null;
    if (
      ["completed", "failed", "cancelled"].includes(saved.state) &&
      Array.isArray(saved.messages)
    )
      return saved;
    const point = await readBoundedText(file + ".turn", 4096)
      .then(JSON.parse)
      .catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
    if (
      point &&
      (point.runId !== runId ||
        point.sessionId !== saved.sessionId ||
        point.blocked)
    )
      return null;
    if (
      point?.terminal?.state === "cancelled" ||
      point?.terminal?.state === "failed"
    )
      return {
        runId,
        sessionId: saved.sessionId,
        state: point.terminal.state,
        messages: [],
      };
    if (point?.terminal && point.terminal.stopReason !== "end_turn")
      return null;
    const id = point?.messageId ?? anchor.messageId;
    if (typeof id !== "string" || !id.startsWith("msg_") || !anchor.createdAt)
      return null;
    const mapping = JSON.parse(
      await readBoundedText(
        join(env.zcodeHome, "v2", "acp-lazy-sessions.json"),
        MAX_EVIDENCE_BYTES,
      ),
    )[saved.sessionId];
    if (mapping?.cwd !== env.cwd || typeof mapping.zcodeSid !== "string")
      return null;
    signal.throwIfAborted();
    const db = new DatabaseSync(join(env.zcodeHome, "cli", "db", "db.sqlite"), {
      readOnly: true,
      allowExtension: false,
    });
    try {
      db.exec("PRAGMA query_only=ON; BEGIN");
      const row = db
        .prepare(
          `SELECT m.id, m.session_id, t.turn_id
        FROM message m JOIN turn_usage t ON m.session_id=t.session_id AND json_extract(m.data,'$.anchor.turnId')=t.turn_id
        WHERE m.session_id=? AND m.id=? AND json_extract(m.data,'$.role')='assistant'
        AND t.status='completed' AND t.started_at>=? AND t.completed_at>=t.started_at
        AND json_extract(m.data,'$.finish')='stop'
        AND NOT EXISTS (SELECT 1 FROM message newer WHERE newer.session_id=m.session_id
          AND json_extract(newer.data,'$.anchor.turnId')=t.turn_id AND newer.sequence>m.sequence)`,
        )
        .get(mapping.zcodeSid, id, anchor.createdAt);
      if (!row || !row.turn_id) return null;
      // A joined background job may produce more than one native turn.
      // Do not elevate an intermediate waiting message to a final reply.
      if (!point?.terminal) {
        const jobs = db
          .prepare(
            `SELECT json_extract(p.data,'$.state.status') status,
          json_extract(p.data,'$.state.input.run_in_background') background,
          substr(json_extract(p.data,'$.state.output'),1,128) output
          FROM part p JOIN message m ON m.id=p.message_id AND m.session_id=p.session_id
          WHERE m.session_id=? AND json_extract(m.data,'$.anchor.turnId')=?
          AND json_extract(p.data,'$.type')='tool'`,
          )
          .iterate(mapping.zcodeSid, row.turn_id);
        for (const job of jobs) {
          if (job.status !== "completed" && job.status !== "error") return null;
          if (!job.background || job.status === "error" || anchor.hostRestarted)
            continue;
          const workId =
            /^Command running in background with ID: (exec_[a-f0-9-]+)\./.exec(
              String(job.output),
            )?.[1];
          if (
            !workId ||
            !db
              .prepare(
                `SELECT 1 FROM message WHERE session_id=?
            AND json_extract(data,'$.anchor.turnId')=? AND json_extract(data,'$.source')='background_task'
            AND json_extract(data,'$.metadata.originMeta.workId')=?`,
              )
              .get(mapping.zcodeSid, row.turn_id, workId)
          )
            return null;
        }
      }
      const parts = db
        .prepare(
          `SELECT json_extract(data,'$.text') AS text FROM part WHERE session_id=? AND message_id=?
        AND json_extract(data,'$.type')='text' ORDER BY sequence`,
        )
        .iterate(mapping.zcodeSid, id);
      let text = "",
        bytes = 0;
      for (const part of parts) {
        if (
          typeof part.text !== "string" ||
          (bytes += Buffer.byteLength(part.text)) > MAX_ANSWER_BYTES
        )
          return null;
        text += part.text;
      }
      signal.throwIfAborted();
      if (!text.trim()) return null;
      return {
        runId,
        sessionId: saved.sessionId,
        state: "completed",
        stopReason: "end_turn",
        messages: [{ id, text, phase: "final_answer" }],
      };
    } finally {
      db.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" ||
      (error as NodeJS.ErrnoException).code === "ERR_SQLITE_ERROR" ||
      error instanceof SyntaxError
    )
      return null;
    throw error;
  }
}
