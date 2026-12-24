import { createHash } from "node:crypto";
import { join } from "node:path";
import { createAgentRegistry } from "acpx/agent-registry";
import { createAcpRuntime, createRuntimeStore } from "acpx/runtime";
import {
  AcpSessionHost,
  type AcpHostEnvironment,
  type AcpInspection,
} from "./acp-session-host.ts";
import { AGENT_PROCESS_ENV_ALLOW } from "./agent-environment.ts";
import { MAX_OBSERVATION_BYTES } from "./output-limits.ts";
import { runBoundedCommand } from "./process-command.ts";
import type { DiscoveredProvider } from "./discovery.ts";
import type {
  ProviderAdapter,
  ProviderAdapterOptions,
} from "./provider-adapter.ts";

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
function choices(option: Record<string, unknown> | undefined) {
  if (option?.type !== "select" || !Array.isArray(option.options)) return [];
  return [
    ...new Set(
      option.options
        .map((item) => object(item).value)
        .filter(
          (v): v is string =>
            typeof v === "string" &&
            !!v.trim() &&
            v.length <= 500 &&
            ![...v].some((char) => char < " "),
        ),
    ),
  ];
}

export function createDoubaoAdapter(
  provider: DiscoveredProvider,
  options: ProviderAdapterOptions,
): ProviderAdapter {
  const bin = provider.executable!;
  const [command, ...args] = /\.[cm]?js$/iu.test(bin)
    ? [process.execPath, bin]
    : [bin];
  const host = new AcpSessionHost<AcpHostEnvironment>({
    agent: "doubao",
    effortKey: "effort",
    finalMessage: "last-on-end-turn",
    async prepare(env) {
      return env;
    },
    runtime(env, _, observers) {
      return createAcpRuntime({
        cwd: env.cwd,
        sessionStore: createRuntimeStore({ stateDir: env.stateDir }),
        agentRegistry: createAgentRegistry({
          overrides: { doubao: [command, ...args, "acp", "serve"] },
        }),
        agentProcessEnvAllow: AGENT_PROCESS_ENV_ALLOW,
        agentProcessEnv: Object.fromEntries(
          Object.entries(options.environment).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        ),
        mcpServers: env.mcpServers,
        permissionMode: "deny-all",
        nonInteractivePermissions: "deny",
        fs: false,
        terminal: false,
        timeoutMs: 30000,
        ...observers,
      });
    },
    inspect(raw, init) {
      if (
        init.result.protocolVersion !== 1 ||
        object(init.result.agentInfo).name !== "doubao" ||
        !Array.isArray(raw) ||
        Buffer.byteLength(JSON.stringify(raw)) > MAX_OBSERVATION_BYTES
      )
        throw new Error("doubao_acp_initialization_invalid");
      const configOptions = raw
        .map(object)
        .filter((o) => o.id === "model" || o.id === "effort");
      const model = configOptions.find((o) => o.id === "model");
      const effort = configOptions.find((o) => o.id === "effort");
      const ids = choices(model),
        currentModelId = model?.currentValue;
      if (
        typeof currentModelId !== "string" ||
        !ids.includes(currentModelId) ||
        ids.length > 256
      )
        throw new Error("doubao_inspection_invalid");
      const caps = object(init.result.agentCapabilities);
      return {
        configOptions,
        currentModelId,
        promptCapabilities: init.promptCapabilities,
        sessionResume: caps.loadSession === true,
        mcpCapabilities: { http: object(caps.mcpCapabilities).http === true },
        models: ids.map((id) => ({
          id,
          efforts: id === currentModelId ? choices(effort) : [],
          ...(id === currentModelId && typeof effort?.currentValue === "string"
            ? { defaultEffort: effort.currentValue }
            : {}),
        })),
      };
    },
  });
  let inspection = options.inspection as AcpInspection | undefined;
  const environment = (
    sessionKey: string,
    cwd: string,
  ): AcpHostEnvironment => ({
    cwd,
    stateDir: join(
      options.stateDir,
      "providers",
      "doubao",
      createHash("sha256").update(sessionKey).digest("hex"),
      "execution",
    ),
  });
  return {
    async inspect(signal) {
      inspection = await host.inspect(
        environment("probe", options.cwd),
        signal,
      );
      // ACP exposes efforts for the current model only. Read the other choices
      // in one native call without switching models in the user's session.
      try {
        const result = await runBoundedCommand(
          command,
          [...args, "model", "list", "--json"],
          {
            env: options.environment,
            cwd: options.cwd,
            signal,
            maxOutputCharacters: MAX_OBSERVATION_BYTES,
          },
        );
        const rows = object(object(JSON.parse(result.stdout)).result).models;
        if (result.exitCode === 0 && Array.isArray(rows)) {
          for (const model of inspection.models) {
            if (model.id === inspection.currentModelId) continue;
            const row = object(
              rows.find((item) => object(item).id === model.id),
            );
            if (
              Array.isArray(row.efforts) &&
              row.efforts.length <= 32 &&
              row.efforts.every(
                (v) => typeof v === "string" && /^[a-z_-]{1,32}$/u.test(v),
              )
            ) {
              model.efforts = row.efforts;
              if (
                typeof row.default_effort === "string" &&
                model.efforts.includes(row.default_effort)
              )
                model.defaultEffort = row.default_effort;
            }
          }
        }
      } catch {
        signal.throwIfAborted();
      }
      return {
        inspection,
        models: inspection.models.map((m) => m.id),
        capabilities: {
          protocol: "acp",
          promptCapabilities: inspection.promptCapabilities,
          browser: "unverified",
          sessionResume: inspection.sessionResume ? "native" : "unsupported",
          resultQuery: "unsupported",
          steering: false,
          exactFinalAnswer: false,
          callerSkills: false,
          permissionInteractions: ["options"],
          desktopTools: "not_reported",
        },
      };
    },
    validate({ model, config }) {
      if (Object.keys(config).some((k) => k !== "effort"))
        throw new Error("unsupported_config");
      const selected = inspection?.models.find(
        (m) => m.id === (model ?? inspection?.currentModelId),
      );
      if (
        config.effort !== undefined &&
        (typeof config.effort !== "string" ||
          !selected?.efforts.includes(config.effort))
      )
        throw new Error("configuration_unavailable");
    },
    environment(input) {
      return {
        ...environment(input.sessionKey, input.workdir),
        deviceMcpServers: input.deviceMcpServers,
      };
    },
    execute(input, env) {
      input.steering(null);
      return host.execute({
        environment: env as AcpHostEnvironment,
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
    close: () => host.close(),
    forgetSession: () => host.close(),
  };
}
