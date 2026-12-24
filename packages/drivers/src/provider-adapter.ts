import { createDoubaoAdapter } from "./doubao.ts";
import { reconcileZcode, type RecoveryAnchor } from "./zcode-recovery.ts";
import { ZcodeHost, type ZcodeHostEnvironment } from "./zcode.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { CodexHost, type CodexHostEnvironment } from "./codex-host.ts";
import { codexToolSearchModels } from "./codex-environment.ts";
import type { CodexInspection } from "./codex.ts";
import { DshHost, type DshHostEnvironment, type DshInspection } from "./dsh.ts";
import type { DiscoveredProvider } from "./discovery.ts";
import type { ImageInput } from "./acp-input.ts";
import type {
  NativePermissionRequest,
  NativePermissionDecision,
} from "./execution.ts";
import type { McpInvocation, McpToolDefinition } from "./mcp-bridge.ts";

export type CodexHostPort = Pick<
  CodexHost,
  "inspect" | "execute" | "reconcile" | "close"
>;
export type DshHostPort = Pick<DshHost, "inspect" | "execute" | "close">;
export interface ProviderCapabilities {
  protocol: "acp";
  steering?: boolean;
  promptCapabilities?: { image: boolean };
  sessionResume: "native" | "unsupported";
  resultQuery: "native" | "unsupported";
  exactFinalAnswer: boolean;
  callerSkills: boolean;
  permissionInteractions: readonly ("options" | "form" | "url")[];
  desktopTools: "connected" | "disabled" | "unavailable" | "not_reported";
  browser: "unverified";
}
export interface ProviderInspection {
  models: string[];
  nativeToolSearchModels?: string[];
  inspection: unknown;
  capabilities: ProviderCapabilities;
}
export interface ProviderExecution {
  runId: string;
  sessionKey: string;
  prompt: string;
  attachments?: ImageInput[];
  model?: string;
  config: Record<string, unknown>;
  resumeSessionId?: string;
  previousRunId?: string;
  retainSession: boolean;
  workdir: string;
  skillDirectory: string;
  signal: AbortSignal;
  tools?: { name: string; definitions: McpToolDefinition[] };
  invocation: McpInvocation;
  ready(sessionId?: string): Promise<void>;
  observe(kind: string, payload: Record<string, unknown>): Promise<void>;
  permission(
    request: NativePermissionRequest,
    signal: AbortSignal,
    responseSent: Promise<void>,
  ): Promise<NativePermissionDecision>;
  steering(
    steer:
      ((text: string) => Promise<"accepted" | "rejected" | "unknown">) | null,
  ): void;
}
export interface ProviderAdapter {
  inspect(signal: AbortSignal): Promise<ProviderInspection>;
  validate(input: Pick<ProviderExecution, "model" | "config">): void;
  /** Private, durable provider context. The device stores it without interpreting it. */
  environment(
    input: Pick<
      ProviderExecution,
      "sessionKey" | "workdir" | "skillDirectory" | "config"
    > & {
      outputDirectory?: string;
      deviceMcpServers?: CodexHostEnvironment["deviceMcpServers"];
    },
  ): unknown;
  execute(input: ProviderExecution, environment?: unknown): Promise<unknown>;
  close(): Promise<void>;
  forgetSession(sessionKey: string): Promise<void>;
}
export interface ProviderAdapterOptions {
  cwd: string;
  stateDir: string;
  environment: NodeJS.ProcessEnv;
  inspection?: unknown;
}
/** Provider selection and native recovery stay behind the same driver boundary. */
export interface ProviderAdapters {
  create(
    provider: DiscoveredProvider,
    options: ProviderAdapterOptions,
    scope: "inspection" | "session",
  ): ProviderAdapter;
  reconcile(
    provider: string,
    context: unknown,
    runId: string,
    signal: AbortSignal,
    anchor?: RecoveryAnchor,
  ): Promise<{
    state: "unknown" | "completed" | "failed" | "cancelled";
  } | null>;
  close(): Promise<void>;
}
export function createProviderAdapters(
  codex: CodexHostPort | (() => CodexHostPort) = () => new CodexHost(),
  dsh: () => DshHostPort = () => new DshHost(),
): ProviderAdapters {
  const createCodex = typeof codex === "function" ? codex : () => codex;
  const recoveryHost = createCodex();
  let inspectionOwnsHost = false;
  return {
    create(provider, options, scope) {
      if (provider.key === "doubao")
        return createDoubaoAdapter(provider, options);
      if (provider.key === "zcode")
        return createZcodeAdapter(provider, options);
      if (provider.key === "dsh")
        return createDshAdapter(provider, { ...options, dsh: dsh() });
      if (scope === "inspection") inspectionOwnsHost = true;
      return createProviderAdapter(provider, {
        ...options,
        codex: scope === "inspection" ? recoveryHost : createCodex(),
      });
    },
    async reconcile(provider, context, runId, signal, anchor) {
      if (provider === "zcode" && context)
        return reconcileZcode(
          context as ZcodeHostEnvironment,
          runId,
          signal,
          anchor,
        );
      if (provider !== "codex" || !context) return null;
      return recoveryHost.reconcile(
        context as CodexHostEnvironment,
        runId,
        signal,
      );
    },
    async close() {
      if (!inspectionOwnsHost) await recoveryHost.close();
    },
  };
}
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function createDshAdapter(
  provider: DiscoveredProvider,
  options: ProviderAdapterOptions & { dsh: DshHostPort },
): ProviderAdapter {
  let inspection = options.inspection as DshInspection | undefined;
  const environment = (
    input: Parameters<ProviderAdapter["environment"]>[0],
  ): DshHostEnvironment => ({
    cwd: input.workdir,
    dshHome: provider.home!,
    dshBin: provider.executable!,
    stateDir: join(
      options.stateDir,
      "providers",
      "dsh",
      digest(input.sessionKey),
      "execution",
    ),
    outputDirectory: input.outputDirectory,
    skillDirectory: input.skillDirectory,
    environment: options.environment,
    deviceMcpServers: input.deviceMcpServers,
  });
  return {
    async inspect(signal) {
      inspection = await options.dsh.inspect(
        environment({
          sessionKey: "probe",
          workdir: options.cwd,
          skillDirectory: "",
          config: {},
        }),
        signal,
      );
      const models = inspection.models.map((model) => model.id);
      return {
        models,
        // The ACP interface does not advertise the installed native client's
        // loading modes. Keep unknown versions on the ordinary catalog.
        ...(provider.version === "0.3.0-rc.4"
          ? { nativeToolSearchModels: models }
          : {}),
        inspection,
        capabilities: {
          protocol: "acp",
          promptCapabilities: inspection.promptCapabilities,
          browser: "unverified",
          sessionResume: inspection.sessionResume ? "native" : "unsupported",
          resultQuery: "unsupported",
          steering: false,
          exactFinalAnswer: false,
          callerSkills: true,
          permissionInteractions: ["options"],
          desktopTools: "not_reported",
        },
      };
    },
    validate({ model, config }) {
      if (Object.keys(config).some((key) => key !== "effort"))
        throw new Error("unsupported_config");
      const selected = inspection?.models.find(
        (value) => value.id === (model ?? inspection?.currentModelId),
      );
      if (
        config.effort !== undefined &&
        (typeof config.effort !== "string" ||
          !selected?.efforts.includes(config.effort))
      )
        throw new Error("configuration_unavailable");
    },
    environment,
    async execute(input, selectedEnvironment) {
      input.steering(null);
      return options.dsh.execute({
        environment: selectedEnvironment as DshHostEnvironment,
        runId: input.runId,
        prompt: input.prompt,
        attachments: input.attachments,
        model: input.model,
        effort:
          typeof input.config.effort === "string"
            ? input.config.effort
            : undefined,
        resumeThreadId: input.resumeSessionId,
        retainSession: input.retainSession,
        signal: input.signal,
        tools: {
          name: input.tools?.name ?? "controller",
          definitions: input.tools?.definitions ?? [],
          invocation: input.invocation,
        },
        onReady: input.ready,
        onEvent: (event) => input.observe("event", event),
        permission: input.permission,
      });
    },
    close: () => options.dsh.close(),
    forgetSession: () => options.dsh.close(),
  };
}

function createZcodeAdapter(
  provider: DiscoveredProvider,
  options: ProviderAdapterOptions,
): ProviderAdapter {
  const host = new ZcodeHost();
  let inspection = options.inspection as DshInspection | undefined;
  const environment = (
    input: Parameters<ProviderAdapter["environment"]>[0],
  ): ZcodeHostEnvironment => ({
    cwd: input.workdir,
    zcodeHome: provider.home!,
    zcodeBin: provider.executable!,
    stateDir: join(
      options.stateDir,
      "providers",
      "zcode",
      digest(input.sessionKey),
      "execution",
    ),
    environment: options.environment,
    deviceMcpServers: input.deviceMcpServers,
  });
  return {
    async inspect(signal) {
      inspection = await host.inspect(
        environment({
          sessionKey: "probe",
          workdir: options.cwd,
          skillDirectory: "",
          config: {},
        }),
        signal,
      );
      const models = inspection.models.map((model) => model.id);
      return {
        models,
        ...(inspection.mcpCapabilities.localToolSearch
          ? { nativeToolSearchModels: models }
          : {}),
        inspection,
        capabilities: {
          protocol: "acp",
          promptCapabilities: inspection.promptCapabilities,
          browser: "unverified",
          sessionResume: inspection.sessionResume ? "native" : "unsupported",
          resultQuery: "native",
          steering: false,
          exactFinalAnswer: false,
          callerSkills: false,
          permissionInteractions: ["options"],
          desktopTools: "not_reported",
        },
      };
    },
    validate({ model, config }) {
      if (Object.keys(config).some((key) => !["effort", "mode"].includes(key)))
        throw new Error("unsupported_config");
      const modeOption = inspection?.configOptions.find(
        (o) => o && typeof o === "object" && "id" in o && o.id === "mode",
      ) as { options?: { value: string }[] } | undefined;
      validateMode(config, modeOption?.options);
      const selected = inspection?.models.find(
        (value) => value.id === (model ?? inspection?.currentModelId),
      );
      if (
        config.effort !== undefined &&
        (typeof config.effort !== "string" ||
          !selected?.efforts.includes(config.effort))
      )
        throw new Error("configuration_unavailable");
    },
    environment,
    async execute(input, selectedEnvironment) {
      input.steering(null);
      return host.execute({
        environment: selectedEnvironment as ZcodeHostEnvironment,
        runId: input.runId,
        prompt: input.prompt,
        attachments: input.attachments,
        model: input.model,
        mode:
          typeof input.config.mode === "string" ? input.config.mode : undefined,
        effort:
          typeof input.config.effort === "string"
            ? input.config.effort
            : undefined,
        resumeThreadId: input.resumeSessionId,
        retainSession: input.retainSession,
        signal: input.signal,
        tools: {
          name: input.tools?.name ?? "controller",
          definitions: input.tools?.definitions ?? [],
          invocation: input.invocation,
        },
        onReady: input.ready,
        onEvent: (event) => input.observe("event", event),
        permission: input.permission,
      });
    },
    close: () => host.close(),
    forgetSession: () => host.close(),
  };
}

const interactions = ["options", "form", "url"] as const;
/** Codex policy and native recovery stay outside device admission. */
export function createProviderAdapter(
  provider: DiscoveredProvider,
  options: ProviderAdapterOptions & { codex: CodexHostPort },
): ProviderAdapter {
  if (provider.key !== "codex") throw new Error("unsupported_provider");
  let inspection = options.inspection as CodexInspection;
  const environment = (
    input: Parameters<ProviderAdapter["environment"]>[0],
  ): CodexHostEnvironment => ({
    cwd: input.workdir,
    codexHome: provider.home!,
    codexBin: provider.executable!,
    stateDir: join(
      options.stateDir,
      "providers",
      "codex",
      digest(input.sessionKey),
      "execution",
    ),
    skillDirectory: input.skillDirectory,
    serviceTier:
      typeof input.config.serviceTier === "string"
        ? input.config.serviceTier
        : undefined,
    nativeMemory:
      input.config.nativeMemory === "disabled" ? "disabled" : undefined,
    environment: options.environment,
    deviceMcpServers: input.deviceMcpServers,
  });
  return {
    async inspect(signal) {
      const probe = environment({
        sessionKey: "probe",
        workdir: options.cwd,
        skillDirectory: "",
        config: {},
      });
      inspection = await options.codex.inspect(probe, signal);
      const models = inspection.models.map((model) => model.id);
      return {
        models,
        nativeToolSearchModels: await codexToolSearchModels(
          probe,
          models,
          signal,
        ),
        inspection,
        capabilities: {
          protocol: "acp",
          promptCapabilities: inspection.promptCapabilities,
          browser: "unverified",
          sessionResume: "native",
          resultQuery: "native",
          steering: true,
          exactFinalAnswer: true,
          callerSkills: true,
          permissionInteractions: interactions,
          desktopTools: inspection.desktopHostState ?? "not_reported",
        },
      };
    },
    validate({ model, config }) {
      if (
        Object.keys(config).some(
          (key) =>
            !["effort", "serviceTier", "mode", "nativeMemory"].includes(key),
        )
      )
        throw new Error("unsupported_config");
      if (
        config.nativeMemory !== undefined &&
        config.nativeMemory !== "disabled"
      )
        throw new Error("unsupported_config");
      const selected = inspection.models.find((value) => value.id === model);
      if (
        (config.effort && !selected?.efforts.includes(String(config.effort))) ||
        (config.serviceTier &&
          !selected?.serviceTiers.includes(String(config.serviceTier)))
      )
        throw new Error("configuration_unavailable");
      validateMode(config, inspection.permissionModes);
    },
    environment,
    async execute(input, selectedEnvironment) {
      return options.codex.execute({
        environment: selectedEnvironment as CodexHostEnvironment,
        runId: input.runId,
        prompt: input.prompt,
        attachments: input.attachments,
        model: input.model,
        mode:
          typeof input.config.mode === "string" ? input.config.mode : undefined,
        effort:
          typeof input.config.effort === "string"
            ? input.config.effort
            : undefined,
        resumeThreadId: input.resumeSessionId,
        previousRunId: input.previousRunId,
        retainSession: input.retainSession,
        signal: input.signal,
        tools: {
          name: input.tools?.name ?? "controller",
          definitions: input.tools?.definitions ?? [],
          invocation: input.invocation,
        },
        onReady: input.ready,
        onEvent: (event) => input.observe("event", event),
        onSteeringReady: input.steering,
        permission: input.permission,
      });
    },
    close: () => options.codex.close(),
    forgetSession: () => options.codex.close(),
  };
}

function validateMode(
  config: Record<string, unknown>,
  modes?: readonly { value: string }[],
): void {
  if (
    config.mode !== undefined &&
    (typeof config.mode !== "string" ||
      !modes?.some((mode) => mode.value === config.mode))
  )
    throw new Error("permission_mode_unavailable");
}
