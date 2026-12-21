import assert from "node:assert/strict";
import { chmod, mkdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { execa } from "execa";
import {
  assertWindowsPrivatePath,
  protectWindowsDirectory,
} from "../../packages/drivers/src/windows-security.ts";

export const supportsDevice =
  (process.platform === "darwin" && process.arch === "arm64") ||
  (process.platform === "win32" && process.arch === "x64");

/** Apply the platform's private-directory protection before writing fixture state. */
export async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await protectWindowsDirectory(path);
}

export async function assertPrivatePath(
  path: string,
  mode: 0o600 | 0o700,
): Promise<void> {
  if (process.platform === "win32") await assertWindowsPrivatePath(path);
  else assert.equal((await stat(path)).mode & 0o777, mode);
}

/** Directory junctions exercise reparse-point boundaries without Windows symlink privileges. */
export const directoryLink = (target: string, path: string) =>
  symlink(target, path, process.platform === "win32" ? "junction" : "dir");

/** A confirmed stop response can precede release of the Windows process working directory. */
export const removeFixtureDirectory = (path: string) =>
  rm(path, {
    recursive: true,
    force: true,
    maxRetries: process.platform === "win32" ? 10 : 0,
    retryDelay: 100,
  });

/** Change only synthetic fixture files when testing rejection of shared permissions. */
export async function shareFixtureFile(path: string): Promise<void> {
  if (process.platform === "win32")
    await execa(
      join(process.env.SYSTEMROOT ?? "C:\\Windows", "System32/icacls.exe"),
      [path, "/grant", "*S-1-1-0:R"],
      { windowsHide: true },
    );
  else await chmod(path, 0o644);
}

export async function fixturePermissions(
  path: string,
): Promise<string | number> {
  if (process.platform !== "win32") return (await stat(path)).mode & 0o777;
  return (
    await execa(
      join(process.env.SYSTEMROOT ?? "C:\\Windows", "System32/icacls.exe"),
      [path],
      { windowsHide: true },
    )
  ).stdout;
}

export async function versionCommand(
  directory: string,
  name: string,
  version: string,
  label = name,
): Promise<string> {
  const path = join(
    directory,
    name + (process.platform === "win32" ? ".cmd" : ""),
  );
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    process.platform === "win32"
      ? `@echo off\r\necho ${label ? label + " " : ""}${version}\r\n`
      : `#!/bin/sh\nprintf '${label ? label + " " : ""}${version}\\n'\n`,
    { mode: 0o700 },
  );
  return path;
}
