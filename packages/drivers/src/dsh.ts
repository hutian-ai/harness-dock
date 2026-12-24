import { fileURLToPath } from "node:url";
import type { McpServerStdio } from "@agentclientprotocol/sdk";
import { AcpSessionHost, type AcpInspection } from "./acp-session-host.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  readFile,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import {
  createAcpRuntime,
  createRuntimeStore,
  type AcpRuntimeOptions,
} from "acpx/runtime";
import { createAgentRegistry } from "acpx/agent-registry";
import { AGENT_PROCESS_ENV_ALLOW } from "./agent-environment.ts";
import { AcpInitialization, type ImageInput } from "./acp-input.ts";
import type {
  NativePermissionDecision,
  NativePermissionRequest,
} from "./execution.ts";
import { type McpInvocation, type McpToolDefinition } from "./mcp-bridge.ts";
import { MAX_OBSERVATION_BYTES } from "./output-limits.ts";

export interface DshHostEnvironment {
  cwd: string;
  dshHome: string;
  dshBin: string;
  stateDir: string;
  environment?: NodeJS.ProcessEnv;
  skillDirectory?: string;
  outputDirectory?: string;
  deviceMcpServers?: McpServerStdio[];
}
export type DshInspection = AcpInspection;
export interface DshEvidence {
  runId: string;
  sessionId?: string;
  state: "unknown" | "completed" | "failed" | "cancelled";
  messages: { id: string; text: string }[];
  stopReason?: string;
  error?: string;
}
export interface DshHostInput<TDelivery = unknown> {
  environment: DshHostEnvironment;
  runId: string;
  prompt: string;
  attachments?: ImageInput[];
  model?: string;
  effort?: string;
  resumeThreadId?: string;
  previousRunId?: string;
  retainSession: boolean;
  signal: AbortSignal;
  tools: {
    name: string;
    definitions: McpToolDefinition[];
    invocation: McpInvocation<TDelivery>;
  };
  onReady(sessionId: string): Promise<void>;
  onEvent(event: Record<string, unknown>): Promise<void>;
  permission?(
    request: NativePermissionRequest,
    signal: AbortSignal,
    responseSent: Promise<void>,
  ): Promise<NativePermissionDecision>;
}
type RuntimeEnvironment = DshHostEnvironment & {
  patchPath?: string;
  receiptPatchPath?: string;
  catalogPatchPath?: string;
  mcpServers?: AcpRuntimeOptions["mcpServers"];
};
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** The selected native installation owns configuration, credentials and policy. */
export function createDshRuntime(
  environment: RuntimeEnvironment,
  command?: string[],
  observers: Pick<AcpRuntimeOptions, "onAcpMessage"> = {},
) {
  const nativeCommand = [".js", ".mjs", ".cjs"].includes(
    extname(environment.dshBin),
  )
    ? [process.execPath, environment.dshBin]
    : [environment.dshBin];
  return createAcpRuntime({
    cwd: environment.cwd,
    sessionStore: createRuntimeStore({ stateDir: environment.stateDir }),
    agentRegistry: createAgentRegistry({
      overrides: {
        dsh: command ?? [
          ...nativeCommand,
          "--profile",
          "acp",
          ...(environment.patchPath ? ["--patch", environment.patchPath] : []),
          ...(environment.receiptPatchPath
            ? ["--patch", environment.receiptPatchPath]
            : []),
          ...(environment.catalogPatchPath
            ? ["--patch", environment.catalogPatchPath]
            : []),
        ],
      },
    }),
    agentProcessEnvAllow: AGENT_PROCESS_ENV_ALLOW,
    agentProcessEnv: {
      ...environment.environment,
      DSH_HOME: environment.dshHome,
    },
    mcpServers: environment.mcpServers,
    permissionMode: "deny-all",
    nonInteractivePermissions: "deny",
    fs: false,
    terminal: false,
    timeoutMs: 30_000,
    ...observers,
  });
}

/** Add a separate named skill provider; never replace the user's existing roots. */
export async function prepareDshEnvironment({
  outputDirectory,
  ...environment
}: DshHostEnvironment): Promise<RuntimeEnvironment> {
  for (const path of [
    environment.cwd,
    environment.dshHome,
    environment.dshBin,
    environment.stateDir,
  ])
    if (!isAbsolute(path)) throw new Error("dsh_paths_must_be_absolute");
  const rel = relative(environment.dshHome, environment.stateDir);
  if (!rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)))
    throw new Error("dsh_state_must_be_separate");
  if (!(await stat(environment.dshHome)).isDirectory())
    throw new Error("dsh_home_unavailable");
  if (!(await stat(environment.cwd)).isDirectory())
    throw new Error("dsh_workspace_unavailable");
  await access(environment.dshBin, 1);
  if (
    environment.skillDirectory &&
    (!isAbsolute(environment.skillDirectory) ||
      !(await stat(environment.skillDirectory)).isDirectory())
  )
    throw new Error("dsh_skill_root_unavailable");
  await mkdir(environment.stateDir, { recursive: true, mode: 0o700 });
  // Keep the ACP process environment stable across turns while publishing the
  // newly prepared directory before each prompt. Workers capture its value at launch.
  if (outputDirectory) {
    if (!isAbsolute(outputDirectory))
      throw new Error("dsh_paths_must_be_absolute");
    const pointer = join(environment.stateDir, "current-output-directory");
    const temp = pointer + "." + randomUUID();
    await writeFile(temp, outputDirectory, { mode: 0o600, flag: "wx" });
    await rename(temp, pointer);
    environment.environment = {
      ...environment.environment,
      HARNESS_DOCK_OUTPUT_PATH_FILE: pointer,
    };
  }
  const receiptDirectory = join(environment.stateDir, "turn-receipts");
  await mkdir(receiptDirectory, { recursive: true, mode: 0o700 });
  const receiptPatchPath = join(
    environment.stateDir,
    "turn-receipt-patch.json",
  );
  const receiptPlugin = {
    id: "harness-dock-turn-receipt",
    name: fileURLToPath(
      new URL("../native/dsh-turn-receipt.mjs", import.meta.url),
    ),
    config: { directory: receiptDirectory },
  };
  await writeFile(
    receiptPatchPath,
    JSON.stringify([{ insert: [receiptPlugin] }]),
    { mode: 0o600 },
  );
  if (!environment.skillDirectory) return { ...environment, receiptPatchPath };
  const patchPath = join(
    environment.stateDir,
    `caller-skills-${hash(environment.skillDirectory)}.json`,
  );
  // JSON is YAML-compatible. Both overlays leave the native profile intact.
  const skillPlugin = {
    id: "harness-dock-caller-skills",
    name: "@deepseek-ai/dsh-skill-filesystem",
    config: {
      providerName: "harness-dock-caller",
      includeDefaultRoots: false,
      customSkillDirs: [environment.skillDirectory],
    },
  };
  await writeFile(patchPath, JSON.stringify([{ insert: [skillPlugin] }]), {
    mode: 0o600,
  });
  return { ...environment, patchPath, receiptPatchPath };
}

function choices(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const row = object(item);
    return typeof row.value === "string" ? [row.value] : choices(row.options);
  });
}
function modelEfforts(options: Record<string, unknown>[]) {
  const setting = options.find((option) => option.id === "reasoning_effort");
  // An empty ACP value means "provider default", not a selectable effort.
  const efforts = [...new Set(choices(setting?.options))].filter(
    (id) =>
      id.trim() && id.length <= 100 && ![...id].some((char) => char < " "),
  );
  const current = setting?.currentValue;
  return {
    efforts,
    ...(typeof current === "string" && efforts.includes(current)
      ? { defaultEffort: current }
      : {}),
  };
}
function inspection(
  configOptions: unknown,
  initialization: AcpInitialization,
): DshInspection {
  if (
    initialization.result.protocolVersion !== 1 ||
    object(initialization.result.agentInfo).name !== "deepseek-harness-acp"
  )
    throw new Error("dsh_acp_initialization_invalid");
  if (
    !Array.isArray(configOptions) ||
    Buffer.byteLength(JSON.stringify(configOptions), "utf8") >
      MAX_OBSERVATION_BYTES
  )
    throw new Error("dsh_inspection_invalid");
  const options = configOptions.map(object);
  const model = options.find((option) => option.id === "model");
  if (
    !model ||
    model.type !== "select" ||
    typeof model.currentValue !== "string"
  )
    throw new Error("dsh_inspection_invalid");
  const capabilities = object(initialization.result.agentCapabilities);
  const resume = object(capabilities.sessionCapabilities).resume;
  const models = choices(model.options);
  if (
    !models.includes(model.currentValue) ||
    models.length > 256 ||
    models.some(
      (id) =>
        !id.trim() || id.length > 500 || [...id].some((char) => char < " "),
    )
  )
    throw new Error("dsh_inspection_invalid");
  return {
    configOptions,
    promptCapabilities: initialization.promptCapabilities,
    currentModelId: model.currentValue,
    sessionResume:
      resume !== null && typeof resume === "object" && !Array.isArray(resume),
    mcpCapabilities: {
      http: object(capabilities.mcpCapabilities).http === true,
    },
    models: [...new Set(models)].map((id) => ({
      id,
      ...(id === model.currentValue ? modelEfforts(options) : { efforts: [] }),
    })),
  };
}

/** Native dsh dialect of the shared ACP session lifecycle. */
export class DshHost<TDelivery = unknown> extends AcpSessionHost<
  RuntimeEnvironment,
  TDelivery
> {
  constructor(runtimeFactory = createDshRuntime) {
    super({
      agent: "dsh",
      prepare: prepareDshEnvironment,
      async mountLargeCatalog(environment, server, directory) {
        // ACP's stdio declaration has no toolLoading option. Use the native
        // client overlay for this process only. The bridge owns its lifetime.
        const catalogPatchPath = join(directory, "caller-mcp.json");
        const plugin = {
          id: "harness-dock-caller-mcp",
          name: "@deepseek-ai/dsh-mcp-client",
          config: {
            serverName: server.name,
            transport: "stdio",
            command: server.command,
            args: server.args,
            env: Object.fromEntries(
              server.env.map(({ name, value }) => [name, value]),
            ),
            cwd: environment.cwd,
            failOnStartupError: true,
            toolLoading: "on-demand",
          },
        };
        await writeFile(
          catalogPatchPath,
          JSON.stringify([{ insert: [plugin] }]),
          {
            mode: 0o600,
            flag: "wx",
          },
        );
        return { ...environment, catalogPatchPath };
      },
      runtime: runtimeFactory,
      inspect: inspection,
      async inspectModelOptions(snapshot, select, signal) {
        // dsh returns dependent choices only for the selected route. Read
        // each reply in order, preserving the original session/new defaults.
        for (const model of snapshot.models) {
          if (model.id === snapshot.currentModelId) continue;
          signal.throwIfAborted();
          try {
            const raw = await select(model.id);
            if (
              !Array.isArray(raw) ||
              Buffer.byteLength(JSON.stringify(raw)) > MAX_OBSERVATION_BYTES
            )
              continue;
            const options = raw.map(object);
            if (
              options.find((o) => o.id === "model")?.currentValue === model.id
            )
              Object.assign(model, modelEfforts(options));
          } catch {
            // A stale or unavailable route must not invalidate the others.
            signal.throwIfAborted();
          }
        }
      },
      async confirmedMessageId(environment, sessionId) {
        try {
          return await readFile(
            join(
              environment.stateDir,
              "turn-receipts",
              hash(sessionId) + ".final",
            ),
            "utf8",
          );
        } catch {
          return undefined;
        }
      },
    });
  }
}
