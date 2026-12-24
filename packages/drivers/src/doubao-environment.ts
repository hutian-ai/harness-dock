import { realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { DiscoveredProvider, ProviderOverride } from "./discovery.ts";
import {
  installedVersion,
  pathCandidates,
  usableFile,
} from "./installation-lookup.ts";

export async function discoverDoubaoInstallation({
  environment,
  homeDirectory,
  override,
  signal,
}: {
  environment: NodeJS.ProcessEnv;
  homeDirectory: string;
  override?: ProviderOverride;
  signal?: AbortSignal;
}): Promise<DiscoveredProvider> {
  signal?.throwIfAborted();
  const descriptor: DiscoveredProvider = {
    key: "doubao",
    displayName: "豆包 CLI",
    status: "not_found",
    executable: null,
    home: homeDirectory,
    version: null,
    source: null,
    candidates: [],
  };
  if (override?.disabled) return { ...descriptor, status: "disabled" };
  // The official CLI owns the OS account directory. It has no separate --home.
  if (override?.home && resolve(override.home) !== resolve(homeDirectory))
    return { ...descriptor, reason: "doubao_custom_home_unsupported" };
  const windows = process.platform === "win32" && process.arch === "x64";
  if (!windows && !(process.platform === "darwin" && process.arch === "arm64"))
    return { ...descriptor, reason: "doubao_unsupported_platform" };
  const explicit = override?.executable;
  const candidates =
    explicit && /[/\\]/u.test(explicit)
      ? [{ path: resolve(explicit), source: "configured" as const }]
      : await pathCandidates(explicit ?? "doubao", environment, signal);
  if (!explicit && !candidates.length) {
    const path = windows
      ? join(
          environment.APPDATA ?? join(homeDirectory, "AppData", "Roaming"),
          "npm",
          "doubao.cmd",
        )
      : join(homeDirectory, ".local", "bin", "doubao");
    if (await usableFile(path)) candidates.push({ path, source: "path" });
  }
  descriptor.candidates = candidates.map((c) => c.path);
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    // Run the npm entry through Dock's Node, never through a shell.
    const path =
      windows && /\.cmd$/iu.test(candidate.path)
        ? join(
            dirname(candidate.path),
            "node_modules",
            "@bytedance",
            "doubao-cli",
            "scripts",
            "run.cjs",
          )
        : candidate.path;
    if (!(await usableFile(path))) continue;
    return {
      ...descriptor,
      status: "installed",
      entrypoint: path,
      executable: await realpath(path),
      source: explicit ? "configured" : candidate.source,
      version: await installedVersion(path, "@bytedance/doubao-cli", signal),
    };
  }
  return {
    ...descriptor,
    reason: explicit
      ? "Configured executable not found"
      : "Install @bytedance/doubao-cli and run doubao login",
  };
}
