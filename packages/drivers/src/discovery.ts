import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { discoverCodexInstallation } from "./codex-environment.ts";
import { discoverDshInstallation } from "./dsh-environment.ts";
import { discoverZcodeInstallation } from "./zcode-environment.ts";
import { discoverDoubaoInstallation } from "./doubao-environment.ts";

const providerDiscovery = {
  codex: discoverCodexInstallation,
  dsh: discoverDshInstallation,
  zcode: discoverZcodeInstallation,
  doubao: discoverDoubaoInstallation,
};
export type ProviderKey = keyof typeof providerDiscovery;
export const providerKeys = Object.freeze(
  Object.keys(providerDiscovery) as ProviderKey[],
);
export function isProviderKey(value: unknown): value is ProviderKey {
  return typeof value === "string" && Object.hasOwn(providerDiscovery, value);
}
export interface ProviderOverride {
  executable?: string;
  home?: string;
  disabled?: boolean;
  /** Local-owner-selected proxy/certificate dependencies; never remote execution input. */
  environment?: Record<string, string>;
}
export interface ProviderDiscoveryOptions {
  environment?: NodeJS.ProcessEnv;
  homeDirectory?: string;
  overrides?: Partial<Record<ProviderKey, ProviderOverride>>;
  signal?: AbortSignal;
}
export interface DiscoveredProvider {
  key: ProviderKey;
  displayName: string;
  /** Installation evidence only; authentication and protocol readiness require a separate probe. */
  status: "installed" | "not_found" | "disabled";
  executable: string | null;
  /** Selected path before symlink resolution. Local only, never part of inventory. */
  entrypoint?: string;
  home: string | null;
  version: string | null;
  source: "bundled" | "managed" | "path" | "app" | "configured" | null;
  candidates: string[];
  reason?: string;
  /** Verified local desktop host discovery only; not a persistent ACP/model connection. */
  desktopHost?: "available" | "unavailable" | "not_applicable";
}
/** Check the selected installation without starting the CLI or reading its settings. */
export async function installationStamp(
  provider: DiscoveredProvider,
): Promise<string | null> {
  if (!provider.executable) return null;
  const path = provider.entrypoint ?? provider.executable;
  try {
    const [target, file] = await Promise.all([
      realpath(path),
      stat(path, { bigint: true }),
      access(path, provider.key === "zcode" ? constants.R_OK : constants.X_OK),
    ]);
    if (target !== provider.executable || !file.isFile()) return null;
    return [
      target,
      file.dev,
      file.ino,
      file.size,
      file.mtimeNs,
      file.ctimeNs,
    ].join("\0");
  } catch {
    return null;
  }
}

export async function discoverProvider(
  key: ProviderKey,
  options: ProviderDiscoveryOptions = {},
): Promise<DiscoveredProvider> {
  options.signal?.throwIfAborted();
  return providerDiscovery[key]({
    environment: options.environment ?? process.env,
    homeDirectory: options.homeDirectory ?? homedir(),
    override: options.overrides?.[key],
    signal: options.signal,
  });
}

/** Discover named installations without reading credentials, opening login, or sending model prompts. */
export async function discoverProviders(
  options: ProviderDiscoveryOptions = {},
): Promise<DiscoveredProvider[]> {
  const providers: DiscoveredProvider[] = [];
  for (const key of providerKeys)
    providers.push(await discoverProvider(key, options));
  return providers;
}
