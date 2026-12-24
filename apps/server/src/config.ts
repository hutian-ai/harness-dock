import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  assertEndpoint,
  DockError,
  id,
  isLoopback,
} from "@harness-dock/protocol";
import { SERVER_MAX_CLIENTS, SERVER_MAX_NODES } from "@harness-dock/client";
import { z } from "zod";

export interface ServerConfig {
  host: string;
  devicePort: number;
  clientPort: number;
  publicEndpoint?: string;
  tls?: { keyFile: string; certFile: string };
  proxyProof?: string;
  requireDeviceMtls?: boolean;
  nodes: Array<
    { nodeId: string; label?: string } & (
      | { bindingId: string; invitationKey: string; token?: never }
      | { bindingId?: never; invitationKey?: never; token: string }
    )
  >;
  requireApplicationMtls?: boolean;
  clients: Array<
    { clientId: string; nodeIds: string[] } & (
      | { token: string; bindingId?: never; publicKey?: never }
      | { bindingId: string; publicKey: string; token?: never }
    )
  >;
}
const text = (max = 4_096) =>
  z
    .string({ error: "invalid_config" })
    .min(1, { error: "invalid_config" })
    .max(max, { error: "invalid_config" });
const objectError = {
  error: (issue: { code: string }) =>
    issue.code === "unrecognized_keys"
      ? "unknown_config_field"
      : "invalid_request",
};
const port = z
  .number({ error: "invalid_port" })
  .int({ error: "invalid_port" })
  .min(0, { error: "invalid_port" })
  .max(65_535, { error: "invalid_port" });
const token = text(512).refine(
  (value) => value.length >= 32 && /^[A-Za-z0-9_-]+$/.test(value),
  { error: "invalid_token" },
);
const configSchema = z.strictObject(
  {
    host: text(253).default("127.0.0.1"),
    devicePort: port.default(48518),
    clientPort: port.default(48519),
    publicEndpoint: text().optional(),
    tls: z
      .strictObject({ keyFile: text(), certFile: text() }, objectError)
      .optional(),
    proxyProof: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    requireDeviceMtls: z.boolean().optional(),
    nodes: z
      .array(
        z
          .strictObject(
            {
              nodeId: id,
              token: token.optional(),
              invitationKey: token.optional(),
              bindingId: id.optional(),
              label: text(256).optional(),
            },
            objectError,
          )
          .transform((node, ctx): ServerConfig["nodes"][number] => {
            const common = {
              nodeId: node.nodeId,
              ...(node.label !== undefined ? { label: node.label } : {}),
            };
            if (node.bindingId && node.invitationKey && !node.token)
              return {
                ...common,
                bindingId: node.bindingId,
                invitationKey: node.invitationKey,
              };
            if (!node.bindingId && node.token && !node.invitationKey)
              return { ...common, token: node.token };
            ctx.addIssue({
              code: "custom",
              message: "invalid_device_authentication",
            });
            return z.NEVER;
          }),
        { error: "invalid_pairing_count" },
      )
      .max(SERVER_MAX_NODES, { error: "invalid_pairing_count" }),
    requireApplicationMtls: z.boolean().optional(),
    clients: z
      .array(
        z
          .strictObject(
            {
              clientId: id,
              token: token.optional(),
              bindingId: id.optional(),
              publicKey: z.base64url().length(87).optional(),
              nodeIds: z
                .array(id, { error: "invalid_node_grants" })
                .max(SERVER_MAX_NODES, { error: "invalid_node_grants" }),
            },
            objectError,
          )
          .transform((client, ctx): ServerConfig["clients"][number] => {
            const { clientId, nodeIds, token, bindingId, publicKey } = client;
            if (token && !bindingId && !publicKey)
              return { clientId, token, nodeIds };
            if (
              !token &&
              bindingId &&
              publicKey &&
              Buffer.from(publicKey, "base64url")[0] === 4
            )
              return { clientId, bindingId, publicKey, nodeIds };
            ctx.addIssue({
              code: "custom",
              message: "invalid_application_authentication",
            });
            return z.NEVER;
          }),
        { error: "invalid_pairing_count" },
      )
      .max(SERVER_MAX_CLIENTS, { error: "invalid_pairing_count" }),
  },
  objectError,
);
export function parseServerConfig(input: unknown): ServerConfig {
  const parsed = configSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    if (/^[a-z_]+$/.test(issue.message)) throw new DockError(issue.message);
    throw parsed.error;
  }
  const { host, devicePort, clientPort, publicEndpoint, tls, nodes, clients } =
    parsed.data;
  if (publicEndpoint) assertEndpoint(publicEndpoint);
  const { proxyProof, requireDeviceMtls } = parsed.data;
  if (requireDeviceMtls && nodes.some((n) => !n.bindingId))
    throw new DockError("device_mtls_required");
  const { requireApplicationMtls } = parsed.data;
  if (
    clients.some(
      (c) => Boolean(c.bindingId) !== Boolean(requireApplicationMtls),
    )
  )
    throw new DockError("application_authentication_mismatch");
  if (requireApplicationMtls || nodes.some((n) => n.bindingId)) {
    if (
      !tls &&
      (!proxyProof ||
        host !== "127.0.0.1" ||
        !publicEndpoint?.startsWith("wss://"))
    )
      throw new DockError("device_mtls_requires_tls_or_proxy");
    if (publicEndpoint && !publicEndpoint.startsWith("wss://"))
      throw new DockError("device_mtls_requires_tls");
  }
  if (devicePort !== 0 && devicePort === clientPort)
    throw new DockError("duplicate_listen_port");
  if (!isLoopback(host) && !tls) throw new DockError("tls_required");
  const nodeIds = new Set<string>(),
    clientIds = new Set<string>(),
    tokens = new Set<string>(),
    owners = new Set<string>();
  const claimToken = (value: string) => {
    if (tokens.has(value)) throw new DockError("duplicate_token");
    tokens.add(value);
  };
  for (const node of nodes) {
    if (nodeIds.has(node.nodeId)) throw new DockError("duplicate_node");
    nodeIds.add(node.nodeId);
    claimToken(node.invitationKey ?? node.token);
  }
  for (const client of clients) {
    if (clientIds.has(client.clientId)) throw new DockError("duplicate_client");
    clientIds.add(client.clientId);
    for (const nodeId of client.nodeIds) {
      if (!nodeIds.has(nodeId)) throw new DockError("unknown_node_grant");
      if (owners.has(nodeId)) throw new DockError("duplicate_node_owner");
      owners.add(nodeId);
    }
    if (client.token) claimToken(client.token);
  }
  if (owners.size !== nodes.length) throw new DockError("unowned_node");
  return {
    host,
    devicePort,
    clientPort,
    ...(publicEndpoint ? { publicEndpoint } : {}),
    tls,
    ...(requireApplicationMtls ? { requireApplicationMtls: true } : {}),
    ...(requireDeviceMtls ? { requireDeviceMtls: true } : {}),
    ...(proxyProof ? { proxyProof } : {}),
    nodes,
    clients,
  };
}

/** Fingerprint of loaded pairing/routing settings, never a substitute for TLS verification. */
export function serverConfigRevision(config: ServerConfig): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        ...parseServerConfig(config),
        tls: Boolean(config.tls),
      }),
    )
    .digest("hex");
}

export async function readServerConfig(
  path: string,
): Promise<{ config: ServerConfig; tls?: { key: string; cert: string } }> {
  const file = await stat(path);
  if (!file.isFile() || file.size > 128 * 1024)
    throw new DockError("invalid_config_file");
  if (process.platform !== "win32" && (file.mode & 0o077) !== 0)
    throw new DockError("config_permissions_require_0600");
  let input: unknown;
  try {
    input = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new DockError("invalid_config_json");
  }
  const config = parseServerConfig(input);
  const tls = config.tls
    ? {
        key: await readFile(resolve(dirname(path), config.tls.keyFile), "utf8"),
        cert: await readFile(
          resolve(dirname(path), config.tls.certFile),
          "utf8",
        ),
      }
    : undefined;
  return { config, tls };
}
