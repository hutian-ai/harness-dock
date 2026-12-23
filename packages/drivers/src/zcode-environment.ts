import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { DiscoveredProvider, ProviderOverride } from "./discovery.ts";
import { usableFile } from "./installation-lookup.ts";

// The desktop app bundles its app-server script outside app.asar. The GUI
// executable and shell shims are not stdio app-server entrypoints.
function desktopEntries(env: NodeJS.ProcessEnv, home: string): string[] {
  if (process.platform === "darwin")
    return ["/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs"];
  if (process.platform !== "win32") return [];
  const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
  const programs = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files";
  return [
    join(local, "Programs"),
    programs,
    env["ProgramFiles(x86)"] || env["PROGRAMFILES(X86)"],
  ].flatMap((root) =>
    root && isAbsolute(root)
      ? [join(root, "ZCode", "resources", "glm", "zcode.cjs")]
      : [],
  );
}

/** Discovery only; the native account is checked by the separate ACP probe. */
export async function discoverZcodeInstallation(options: {
  environment: NodeJS.ProcessEnv;
  homeDirectory: string;
  override?: ProviderOverride;
  signal?: AbortSignal;
}): Promise<DiscoveredProvider> {
  options.signal?.throwIfAborted();
  const home = resolve(
    options.override?.home ??
      options.environment.ZCODE_HOME ??
      join(options.homeDirectory, ".zcode"),
  );
  const descriptor: DiscoveredProvider = {
    key: "zcode",
    displayName: "ZCode",
    status: "not_found",
    executable: null,
    home,
    version: null,
    source: null,
    candidates: [],
  };
  if (options.override?.disabled) return { ...descriptor, status: "disabled" };
  const explicit = options.override?.executable;
  const candidates =
    explicit === undefined
      ? desktopEntries(options.environment, options.homeDirectory)
      : explicit
        ? [resolve(explicit)]
        : [];
  for (const path of candidates) {
    options.signal?.throwIfAborted();
    if (!(await usableFile(path, true))) continue;
    return {
      ...descriptor,
      status: "installed",
      entrypoint: path,
      executable: await realpath(path),
      source: explicit ? "configured" : "app",
      candidates,
    };
  }
  return {
    ...descriptor,
    candidates,
    reason: candidates.length
      ? "zcode_installation_not_found"
      : "zcode_installation_not_configured",
  };
}
