import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { assertWindowsPrivatePath } from "@harness-dock/drivers";
import { parseInvitationLink } from "@harness-dock/protocol";
import { prepareDeviceHome, readConfig } from "./config.ts";
import {
  claimInvitation,
  clearConnectionRecovery,
  readConnectionRecovery,
  saveConnectionRecovery,
} from "./invitation.ts";
import { control } from "./local-control.ts";
import { sessionCertificate } from "./device-certificate.ts";

// Explicit, offline migration only. Keep local state, native sessions and node grants.
export async function bindExistingDevice(
  path: string,
  invitationFile?: string,
) {
  const info = await lstat(path);
  if (
    !info.isFile() ||
    (process.platform !== "win32" &&
      (info.uid !== process.getuid?.() || info.mode & 0o077))
  )
    throw new Error("invalid_config_file_permissions");
  const original = await readFile(path);
  const config = await readConfig(path);
  if (await control(config, "status"))
    throw new Error("stop_idle_device_before_binding");
  await prepareDeviceHome({ ...config, home: dirname(path) });
  let saved = await readConnectionRecovery(path);
  if (!saved) {
    if (!invitationFile) throw new Error("binding_invitation_required");
    await assertWindowsPrivatePath(invitationFile);
    const file = await lstat(invitationFile);
    if (
      !file.isFile() ||
      file.size > 4096 ||
      (process.platform !== "win32" &&
        (file.uid !== process.getuid?.() || file.mode & 0o077))
    )
      throw new Error("invalid_invitation_file_permissions");
    const link = (await readFile(invitationFile, "utf8")).trim();
    const { envelope } = parseInvitationLink(link);
    if (
      envelope.version !== 2 ||
      envelope.nodeId !== config.nodeId ||
      envelope.endpoint !== config.endpoint ||
      envelope.bindingId === config.identity?.bindingId
    )
      throw new Error("setup_identity_conflict");
    const claim = await claimInvitation(link, config.caFile);
    saved = { version: 1, ...claim, cwd: config.cwd, caFile: config.caFile };
    await saveConnectionRecovery(path, saved);
  } else if (invitationFile) throw new Error("connection_recovery_pending");
  const { identity, token } = saved;
  if (
    !identity ||
    saved.nodeId !== config.nodeId ||
    saved.endpoint !== config.endpoint ||
    saved.cwd !== config.cwd ||
    saved.caFile !== config.caFile
  )
    throw new Error("setup_identity_conflict");
  await sessionCertificate(
    config.nodeId,
    config.endpoint,
    identity,
    config.caFile ? await readFile(config.caFile, "utf8") : undefined,
  );
  const tmp = path + "." + randomUUID() + ".tmp";
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      await file.writeFile(
        JSON.stringify({ ...config, identity, token }, null, 2),
      );
      await file.sync();
    } finally {
      await file.close();
    }
    await readConfig(tmp);
    if (
      (await control(config, "status")) ||
      !(await readFile(path)).equals(original)
    )
      throw new Error("device_changed_during_binding");
    await rename(tmp, path);
    if (process.platform !== "win32") {
      const dir = await open(dirname(path), "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    }
    await clearConnectionRecovery(path);
  } finally {
    await rm(tmp, { force: true });
  }
  return { authentication: "mtls", applied: "pending_start" };
}
