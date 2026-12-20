import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  assertWindowsPrivatePath,
  providerKeys,
  type ProviderKey,
} from "@harness-dock/drivers";
import { z } from "zod";

const server = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  command: z.string().refine(isAbsolute),
  args: z.array(z.string()),
});
const manifest = z.partialRecord(
  z.enum(providerKeys),
  z
    .array(server)
    .refine(
      (servers) =>
        new Set(servers.map((entry) => entry.name)).size === servers.length,
    ),
);

/** Only the device owner can add executables. Callers supply tools through their existing bridge. */
export async function readDeviceMcpServers(
  stateDir: string,
  provider: ProviderKey,
) {
  const path = join(stateDir, "provider-mcp.json");
  let file;
  try {
    file = await open(
      path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    await assertWindowsPrivatePath(path);
    const info = await file.stat();
    if (
      !info.isFile() ||
      (process.platform !== "win32" &&
        (info.mode & 0o077 || info.uid !== process.getuid?.()))
    )
      throw new Error("device_mcp_manifest_requires_owner_only");
    const parsed = manifest.safeParse(JSON.parse(await file.readFile("utf8")));
    if (!parsed.success) throw new Error("invalid_device_mcp_manifest");
    return parsed.data[provider]?.map((entry) => ({ ...entry, env: [] }));
  } finally {
    await file.close();
  }
}
