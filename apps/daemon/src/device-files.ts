import { providerKeys } from "@harness-dock/drivers";
import type { OutputChunk, OutputManifest } from "@harness-dock/protocol";
import type { FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  readdir,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export interface DeviceFile {
  path: string;
  contentBase64: string;
  executable?: boolean;
}
export interface PreparedDirectories {
  workdir: string;
  skillDirectory: string;
  outputDirectory: string;
  workspaceOutput?: { dev: number; ino: number };
}
export interface DeviceOutput {
  reference: string;
  name: string;
  sha256: string;
  contentBase64: string;
}
const MAX_FILE = 8 * 1024 * 1024,
  MAX_TOTAL = 16 * 1024 * 1024,
  MAX_FILES = 64;

/** Anchor every managed ancestor; checking only the final directory misses parent links. */
async function checkedDirectories(
  stateDir: string,
  path: string,
): Promise<() => Promise<void>> {
  const root = resolve(stateDir),
    target = resolve(path),
    rel = relative(root, target);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`))
    throw new Error("unsafe_managed_directory");
  let current = root;
  const identities: { path: string; dev: number; ino: number }[] = [];
  for (const part of ["", ...rel.split(sep).filter(Boolean)]) {
    if (part) current = join(current, part);
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error("unsafe_managed_directory");
    identities.push({ path: current, dev: info.dev, ino: info.ino });
  }
  return async () => {
    for (const expected of identities) {
      const info = await lstat(expected.path);
      if (
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        info.dev !== expected.dev ||
        info.ino !== expected.ino
      )
        throw new Error("unsafe_managed_directory");
    }
  };
}

async function directory(path: string, root = path): Promise<void> {
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`))
    throw new Error("unsafe_managed_directory");
  await mkdir(root, { recursive: true, mode: 0o700 });
  let current = root;
  for (const part of ["", ...rel.split(sep).filter(Boolean)]) {
    if (part) {
      current = join(current, part);
      await mkdir(current, { mode: 0o700 }).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error("unsafe_managed_directory");
  }
}
function safeRelative(path: string): string[] {
  const parts = path.split("/");
  if (
    !path ||
    isAbsolute(path) ||
    path.includes("\\") ||
    parts.length > 12 ||
    parts.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        part.includes("\0") ||
        (process.platform === "win32" &&
          (/[<>:"|?*]/u.test(part) ||
            [...part].some((char) => char < " ") ||
            /[. ]$/u.test(part) ||
            /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(
              part,
            ))),
    )
  )
    throw new Error("unsafe_file_path");
  return parts;
}
export async function prepareDirectories(
  stateDir: string,
  runId: string,
  sessionKey: string,
  files: DeviceFile[],
  cwd: string,
  workspaceOutput = false,
): Promise<PreparedDirectories> {
  if (!Array.isArray(files) || files.length > MAX_FILES)
    throw new Error("file_limits_exceeded");
  const seen = new Set<string>();
  let total = 0;
  const decoded = files.map((file) => {
    if (
      typeof file.path !== "string" ||
      typeof file.contentBase64 !== "string" ||
      (file.executable !== undefined && typeof file.executable !== "boolean")
    )
      throw new Error("invalid_file");
    const parts = safeRelative(file.path);
    const fileKey =
      process.platform === "win32" ? file.path.toLowerCase() : file.path;
    if (
      seen.has(fileKey) ||
      file.contentBase64.length > Math.ceil(MAX_FILE / 3) * 4
    )
      throw new Error("file_limits_exceeded");
    seen.add(fileKey);
    const bytes = Buffer.from(file.contentBase64, "base64");
    if (bytes.toString("base64") !== file.contentBase64)
      throw new Error("invalid_base64");
    total += bytes.length;
    if (bytes.length > MAX_FILE || total > MAX_TOTAL)
      throw new Error("file_limits_exceeded");
    return { parts, bytes, executable: file.executable };
  });
  await directory(stateDir);
  const sessions = join(stateDir, "sessions"),
    runs = join(stateDir, "prepared");
  await directory(sessions, stateDir);
  await directory(runs, stateDir);
  const workdir = cwd;
  const session = join(sessions, digest(sessionKey));
  await directory(session, stateDir);
  const root = join(runs, digest(runId));
  await mkdir(root, { mode: 0o700 }); // Fresh publication boundary; caller handles idempotent preparation.
  const skillKey = digest(
    JSON.stringify(
      files
        .map((file) => [
          file.path,
          file.contentBase64,
          file.executable ?? false,
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ),
  );
  const result = {
    workdir,
    skillDirectory: join(session, `skills-${skillKey}`),
    outputDirectory: join(root, "output"),
  };
  let existingSkills = false;
  try {
    const info = await lstat(result.skillDirectory);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error("unsafe_managed_directory");
    existingSkills = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await directory(result.skillDirectory, stateDir);
    await directory(result.outputDirectory, stateDir);
    if (existingSkills)
      await verifySkillFiles(stateDir, result.skillDirectory, files);
    for (const file of existingSkills ? [] : decoded) {
      let parent = result.skillDirectory;
      for (const part of file.parts.slice(0, -1)) {
        parent = join(parent, part);
        await directory(parent, stateDir);
      }
      const handle = await open(
        join(parent, file.parts.at(-1)!),
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        file.executable ? 0o700 : 0o600,
      );
      try {
        await handle.writeFile(file.bytes);
      } finally {
        await handle.close();
      }
    }
    if (workspaceOutput) {
      // The native sandbox already permits the configured workspace. Reserve a fresh
      // private directory for this receipt and never adopt an existing user's directory.
      const verify = await checkedDirectories(cwd, cwd);
      const output = await mkdtemp(join(cwd, ".harness-dock-output-"));
      await verify();
      const info = await lstat(output);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error("unsafe_output_path");
      result.outputDirectory = output;
      return { ...result, workspaceOutput: { dev: info.dev, ino: info.ino } };
    }
    return result;
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    if (!existingSkills)
      await rm(result.skillDirectory, { recursive: true, force: true });
    throw error;
  }
}
const OUTPUT_CHUNK = 2 * 1024 * 1024;
async function readRange(file: FileHandle, offset: number, length: number) {
  const bytes = Buffer.alloc(length);
  let count = 0;
  while (count < length) {
    const { bytesRead } = await file.read(
      bytes,
      count,
      length - count,
      offset + count,
    );
    if (!bytesRead) throw new Error("output_changed");
    count += bytesRead;
  }
  return bytes;
}

// Keep the existing bounded whole-directory operation for older clients and skill verification.
export async function collectFiles(
  stateDir: string,
  directory: string,
  identity?: { dev: number; ino: number },
): Promise<DeviceOutput[]> {
  const result: DeviceOutput[] = [];
  await visitOutputs(
    stateDir,
    directory,
    identity,
    MAX_TOTAL,
    async (file, path, size) => {
      if (size > MAX_FILE) throw new Error("file_limits_exceeded");
      const content = await readRange(file, 0, size);
      result.push({
        reference: path,
        name: basename(path),
        sha256: createHash("sha256").update(content).digest("hex"),
        contentBase64: content.toString("base64"),
      });
    },
  );
  return result;
}

export async function readOutputFiles(
  stateDir: string,
  directory: string,
  identity: { dev: number; ino: number } | undefined,
  request: unknown,
  maxBytes: number,
): Promise<OutputManifest | OutputChunk> {
  if (!request || typeof request !== "object" || !("mode" in request))
    throw new Error("invalid_output_request");
  if (request.mode === "manifest") {
    const files: OutputManifest["files"] = [];
    await visitOutputs(
      stateDir,
      directory,
      identity,
      maxBytes,
      async (file, reference, size) => {
        const hash = createHash("sha256");
        for (let offset = 0; offset < size; offset += OUTPUT_CHUNK)
          hash.update(
            await readRange(
              file,
              offset,
              Math.min(size - offset, OUTPUT_CHUNK),
            ),
          );
        files.push({
          reference,
          name: basename(reference),
          size,
          sha256: hash.digest("hex"),
        });
      },
    );
    return { files };
  }
  if (
    request.mode !== "chunk" ||
    !("reference" in request) ||
    typeof request.reference !== "string" ||
    !("offset" in request) ||
    typeof request.offset !== "number" ||
    !Number.isSafeInteger(request.offset) ||
    request.offset < 0
  )
    throw new Error("invalid_output_request");
  const { reference, offset } = request;
  // Match an enumerated regular file. Never resolve client-supplied paths.
  let chunk: OutputChunk | undefined;
  await visitOutputs(
    stateDir,
    directory,
    identity,
    maxBytes,
    async (file, path, size) => {
      if (offset >= size) throw new Error("invalid_output_offset");
      const data = await readRange(
        file,
        offset,
        Math.min(OUTPUT_CHUNK, size - offset),
      );
      chunk = {
        reference: path,
        offset,
        size,
        contentBase64: data.toString("base64"),
      };
    },
    reference,
  );
  if (!chunk) throw new Error("output_not_found");
  return chunk;
}

async function visitOutputs(
  stateDir: string,
  directory: string,
  identity: { dev: number; ino: number } | undefined,
  maxBytes: number,
  read: (file: FileHandle, path: string, size: number) => Promise<void>,
  selection?: string,
) {
  let total = 0,
    files = 0,
    visited = 0;
  const root = resolve(directory);
  const verifyRoot = await checkedDirectories(stateDir, root);
  if (identity) {
    const info = await lstat(root);
    if (info.dev !== identity.dev || info.ino !== identity.ino)
      throw new Error("unsafe_output_path");
    await verifyRoot();
  }
  async function visit(folder: string, depth: number): Promise<void> {
    if (depth > 12) throw new Error("file_limits_exceeded");
    const verifyFolder = await checkedDirectories(stateDir, folder);
    const entries = await readdir(folder, { withFileTypes: true });
    visited += entries.length;
    if (visited > MAX_FILES * 12 || entries.length > MAX_FILES)
      throw new Error("file_limits_exceeded");
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(folder, entry.name);
      if (entry.isSymbolicLink()) throw new Error("unsafe_output_path");
      if (entry.isDirectory()) {
        await visit(path, depth + 1);
        continue;
      }
      if (!entry.isFile()) throw new Error("unsafe_output_path");
      await verifyFolder();
      // Apply the same directory budget even when fetching just one range.
      const expected = await lstat(path);
      if (!expected.isFile() || expected.nlink !== 1)
        throw new Error("unsafe_output_path");
      total += expected.size;
      if (total > maxBytes || ++files > MAX_FILES)
        throw new Error("file_limits_exceeded");
      if (selection !== undefined && path !== selection) continue;
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.dev !== expected.dev ||
          stat.ino !== expected.ino
        )
          throw new Error("unsafe_output_path");
        if (stat.size !== expected.size) throw new Error("output_changed");
        await read(file, path, stat.size);
        const after = await file.stat();
        if (
          after.size !== stat.size ||
          after.mtimeMs !== stat.mtimeMs ||
          after.nlink !== 1
        )
          throw new Error("output_changed");
        await verifyFolder();
      } finally {
        await file.close();
      }
    }
    await verifyFolder();
  }
  await visit(root, 0);
  await verifyRoot();
}
export async function releaseDirectories(
  stateDir: string,
  runId: string,
  directories?: PreparedDirectories,
): Promise<void> {
  if (directories?.workspaceOutput)
    await removeManagedDirectory(
      directories.workdir,
      directories.outputDirectory,
      directories.workspaceOutput,
    );
  await removeManagedDirectory(
    stateDir,
    join(stateDir, "prepared", digest(runId)),
  );
}

async function removeManagedDirectory(
  stateDir: string,
  target: string,
  identity?: { dev: number; ino: number },
): Promise<void> {
  let verifyParents: () => Promise<void>;
  try {
    verifyParents = await checkedDirectories(stateDir, resolve(target, ".."));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  let verifyTarget: () => Promise<void>;
  try {
    verifyTarget = await checkedDirectories(stateDir, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      await verifyParents();
      return;
    }
    throw error;
  }
  const handle =
    process.platform === "win32"
      ? undefined
      : await open(
          target,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
  try {
    const expected = handle ? await handle.stat() : await lstat(target);
    if (
      identity &&
      (identity.dev !== expected.dev || identity.ino !== expected.ino)
    )
      throw new Error("unsafe_managed_directory");
    await verifyTarget();
    const quarantine = await mkdtemp(join(stateDir, ".release-"));
    const verifyQuarantine = await checkedDirectories(stateDir, quarantine);
    const moved = join(quarantine, "run");
    await verifyTarget();
    await rename(target, moved);
    const actual = await lstat(moved);
    // A changed source is retained for inspection, never recursively deleted.
    if (
      !actual.isDirectory() ||
      actual.isSymbolicLink() ||
      actual.dev !== expected.dev ||
      actual.ino !== expected.ino
    )
      throw new Error("unsafe_managed_directory");
    await verifyQuarantine();
    await rm(moved, { recursive: true, force: true });
    await verifyQuarantine();
    await rmdir(quarantine);
  } finally {
    await handle?.close();
  }
}

/** Reusing immutable skill paths must not trust files a provider could have changed. */
export async function verifySkillFiles(
  stateDir: string,
  directory: string,
  expected: DeviceFile[],
): Promise<void> {
  const root = resolve(directory);
  const files = await collectFiles(stateDir, directory);
  if (files.length !== expected.length) throw new Error("skill_cache_mismatch");
  const byPath = new Map(expected.map((file) => [file.path, file]));
  const expectedDirectories = new Set<string>();
  for (const file of expected) {
    const parts = file.path.split("/");
    for (let end = 1; end < parts.length; end++)
      expectedDirectories.add(parts.slice(0, end).join("/"));
  }
  async function verifyDirectories(folder: string, prefix = ""): Promise<void> {
    for (const entry of await readdir(folder, { withFileTypes: true }))
      if (entry.isDirectory()) {
        const key = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (!expectedDirectories.has(key))
          throw new Error("skill_cache_mismatch");
        await verifyDirectories(join(folder, entry.name), key);
      }
  }
  await verifyDirectories(directory);
  for (const file of files) {
    const target = byPath.get(
      relative(root, file.reference).split("\\").join("/"),
    );
    if (!target || target.contentBase64 !== file.contentBase64)
      throw new Error("skill_cache_mismatch");
    const info = await lstat(file.reference);
    if (
      process.platform !== "win32" &&
      (info.mode & 0o777) !== (target.executable ? 0o700 : 0o600)
    )
      throw new Error("skill_cache_mismatch");
  }
}

/** Counts only managed files, without following links into the user work directory. */
export async function managedStateBytes(
  stateDir: string,
  maxBytes: number,
  workspaceOutputs: PreparedDirectories[] = [],
): Promise<number> {
  let bytes = 0,
    visited = 0;
  async function readInfo(path: string) {
    try {
      return await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
  function inspect(path: string, depth: number) {
    if (depth > 64 || ++visited > 200_000) {
      bytes = maxBytes + 1;
      return;
    }
    return readInfo(path);
  }
  async function visit(
    path: string,
    depth: number,
    info: Awaited<ReturnType<typeof inspect>>,
  ): Promise<void> {
    if (!info || bytes > maxBytes) return;
    // A directory may have changed while earlier batch entries were visited; recheck before opening it.
    if (info.isDirectory() && !info.isSymbolicLink())
      info = await readInfo(path);
    if (!info) return;
    if (!info.isDirectory() || info.isSymbolicLink()) {
      bytes += info.size;
      return;
    }
    const directory = await opendir(path);
    let batch: string[] = [];
    const flush = async () => {
      const paths = batch;
      batch = [];
      // Finish this bounded batch before descending; recursive directories cannot multiply concurrency.
      const items = await Promise.all(
        paths.map((child) => inspect(child, depth + 1)),
      );
      for (let index = 0; index < paths.length && bytes <= maxBytes; index++) {
        const item = items[index];
        if (!item) continue;
        if (!item.isDirectory() || item.isSymbolicLink()) bytes += item.size;
        else await visit(paths[index]!, depth + 1, item);
      }
    };
    for await (const entry of directory) {
      batch.push(join(path, entry.name));
      if (batch.length === 32) await flush();
      if (bytes > maxBytes) return;
    }
    await flush();
  }
  await visit(stateDir, 0, await inspect(stateDir, 0));
  for (const { outputDirectory, workspaceOutput } of workspaceOutputs) {
    if (bytes >= maxBytes) break;
    if (!workspaceOutput || outputDirectory.startsWith(resolve(stateDir) + sep))
      continue;
    const info = await inspect(outputDirectory, 0);
    if (
      info &&
      info.dev === workspaceOutput.dev &&
      info.ino === workspaceOutput.ino
    )
      await visit(outputDirectory, 0, info);
  }
  return bytes;
}

/** Only derived homes and skills are removed; the configured cwd and original provider homes are never targets. */
export async function forgetSessionDirectories(
  stateDir: string,
  sessionKey: string,
): Promise<void> {
  const key = digest(sessionKey);
  for (const parts of [
    ["sessions", key],
    ...providerKeys.map((provider) => ["providers", provider, key]),
  ])
    await removeManagedDirectory(stateDir, join(stateDir, ...parts));
}
