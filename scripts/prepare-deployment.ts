import { constants } from "node:fs";
import { copyFile, lstat, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

// Only run on a fresh pnpm deploy tree. Never edit hard-linked store files.
export async function prepareDeployment(
  root: string,
  daemon: boolean,
): Promise<void> {
  async function visit(directory: string, prefix: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const key = prefix + entry.name;
      if (entry.isDirectory()) {
        await visit(path, key + "/");
        continue;
      }
      if (!entry.isFile()) continue;
      // Keep declarations covered by the ACPX patch for offline patch verification.
      if (
        daemon &&
        (/\.[cm]?js\.map$/u.test(key) ||
          (/\.d\.[cm]?ts(?:\.map)?$/u.test(key) &&
            !/\/acpx\/dist\/[^/]+$/u.test(key)) ||
          /(?:^|\/)node_modules\/zod\/src\/.*\.ts$/u.test(key))
      ) {
        await unlink(path);
      } else if ((await lstat(path)).nlink > 1) {
        const copy = path + ".dock-copy-" + process.pid;
        await copyFile(
          path,
          copy,
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        );
        await rename(copy, path);
      }
    }
  }
  await visit(root, "");
}
