import { z } from "zod";

export const concurrencyPolicySchema = z.strictObject({
  enabled: z.boolean(),
  maximum: z.int().positive(),
});
export type ConcurrencyPolicy = z.infer<typeof concurrencyPolicySchema>;

/** Owner-configured bounds; execution requests cannot raise these limits. */
export const DEVICE_RESOURCES = {
  maxConcurrentExecutions: 10,
  historyRetentionMs: 7 * 24 * 60 * 60_000,
  preparationTtlMs: 24 * 60 * 60_000,
  maxStateBytes: 512 * 1024 * 1024,
  maxIdentities: 100_000,
  maxEventBytes: 256 * 1024,
  maxRunEventBytes: 32 * 1024 * 1024,
  maxRunEvents: 10_000,
  maxPageBytes: 1024 * 1024,
  maxResultBytes: 16 * 1024 * 1024,
} as const;
export type DeviceResourceLimits = {
  [K in keyof typeof DEVICE_RESOURCES]: number;
} & {
  /** Only explicitly configured devices expire providers on idle. */
  idleTimeoutMs?: number;
};
export function resourceLimits(
  input: Partial<DeviceResourceLimits> = {},
): DeviceResourceLimits {
  for (const [key, value] of Object.entries(input))
    if (
      (key !== "idleTimeoutMs" && !Object.hasOwn(DEVICE_RESOURCES, key)) ||
      !Number.isSafeInteger(value) ||
      value <= 0
    )
      throw new Error("invalid_resource_limit");
  const limits = { ...DEVICE_RESOURCES, ...input };
  if (
    (limits.idleTimeoutMs !== undefined &&
      limits.idleTimeoutMs > 2_147_483_647) ||
    limits.maxPageBytes < limits.maxEventBytes ||
    limits.maxRunEventBytes < limits.maxEventBytes
  )
    throw new Error("invalid_resource_limit");
  return limits;
}
