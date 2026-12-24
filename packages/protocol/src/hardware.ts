import { execFile } from "node:child_process";
import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { request } from "node:https";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  deviceCertificateProof,
  applicationCertificateProof,
} from "./invitation.ts";

export const hardwareIdentity = z.strictObject({
  bindingId: z.uuid(),
  handle: z.string().min(1).max(8192),
  origin: z.url({ protocol: /^https$/ }),
});
export type HardwareIdentity = z.infer<typeof hardwareIdentity>;

async function hardware(
  input: { handle: string; message: string } | Record<string, never>,
) {
  const windows = process.platform === "win32";
  if (!windows && process.platform !== "darwin")
    throw new Error("device_hardware_key_unavailable");
  const helper = fileURLToPath(
    new URL("../dist/device-key" + (windows ? ".ps1" : ""), import.meta.url),
  );
  const systemRoot =
    process.env.SYSTEMROOT ?? process.env.SystemRoot ?? "C:\\Windows";
  const command = windows
    ? join(
        systemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      )
    : helper;
  const args = windows
    ? [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        await readFile(helper, "utf8"),
      ]
    : [];
  return new Promise<string[]>((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        timeout: 15000,
        maxBuffer: 16384,
        windowsHide: true,
        encoding: "utf8",
        ...(windows
          ? {
              cwd: systemRoot,
              env: {
                SystemRoot: systemRoot,
                PSModulePath: join(
                  systemRoot,
                  "System32/WindowsPowerShell/v1.0/Modules",
                ),
                USERPROFILE: process.env.USERPROFILE,
                LOCALAPPDATA: process.env.LOCALAPPDATA,
                TEMP: process.env.TEMP,
                TMP: process.env.TMP,
              },
            }
          : {}),
      },
      (err, out) => {
        if (err) reject(new Error("device_hardware_key_unavailable"));
        else resolve(out.trim().split(/\r?\n/));
      },
    );
    child.stdin?.on("error", () =>
      reject(new Error("device_hardware_key_unavailable")),
    );
    child.stdin?.end(JSON.stringify(input));
  });
}

export async function createDeviceKey() {
  const [handle, point] = await hardware({});
  if (!handle || !point || Buffer.from(point, "base64").length !== 65)
    throw new Error("device_hardware_key_unavailable");
  return {
    handle,
    publicKey: Buffer.from(point, "base64").toString("base64url"),
  };
}

function post(url: URL, body: object, ca?: string) {
  return new Promise<unknown>((resolve, reject) => {
    const fail = () => reject(new Error("device_certificate_unavailable"));
    const req = request(
      url,
      {
        method: "POST",
        agent: false,
        ca,
        rejectUnauthorized: true,
        signal: AbortSignal.timeout(15000),
        headers: { "content-type": "application/json" },
      },
      (res) => {
        let data = "";
        res.on("error", fail);
        if (res.statusCode !== 200) {
          res.destroy();
          fail();
          return;
        }
        res.on("data", (chunk) => {
          data += chunk;
          if (data.length > 8192)
            res.destroy(new Error("certificate_too_large"));
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            fail();
          }
        });
      },
    );
    req.on("error", fail);
    req.end(JSON.stringify(body));
  });
}

// Sign a fresh TLS key with the non-exportable identity. The short-lived private
// key is supplied only to Node's TLS stack, never written to the device config.
export async function sessionCertificate(
  nodeId: string,
  endpoint: string,
  identity: HardwareIdentity,
  ca?: string,
  role: "device" | "application" = "device",
) {
  const { bindingId, handle, origin } = identity;
  const application = role === "application";
  const url = new URL(
    application ? "/applications/certificate" : "/devices/certificate",
    origin,
  );
  const subject = application
    ? { clientId: nodeId, bindingId }
    : { nodeId, bindingId };
  const target = new URL(endpoint);
  if (
    url.protocol !== "https:" ||
    target.protocol !== "wss:" ||
    url.hostname !== target.hostname ||
    url.origin !== origin
  )
    throw new Error("invalid_device_certificate_origin");
  const { challenge } = z
    .strictObject({ challenge: z.hex().length(64) })
    .parse(await post(url, subject, ca));
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const { x, y } = publicKey.export({ format: "jwk" });
  const sessionKey = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x!, "base64url"),
    Buffer.from(y!, "base64url"),
  ]).toString("base64url");
  const [raw] = await hardware({
    handle,
    message: (application
      ? applicationCertificateProof
      : deviceCertificateProof)(
      nodeId,
      bindingId,
      challenge,
      sessionKey,
    ).toString("base64"),
  });
  if (!raw || Buffer.from(raw, "base64").length !== 64)
    throw new Error("device_hardware_key_unavailable");
  const signature = Buffer.from(raw, "base64").toString("base64url");
  const { cert } = z
    .strictObject({ cert: z.string().max(4096) })
    .parse(
      await post(url, { ...subject, challenge, sessionKey, signature }, ca),
    );
  if (!new X509Certificate(cert).checkPrivateKey(privateKey))
    throw new Error("device_certificate_mismatch");
  return { cert, key: privateKey.export({ format: "pem", type: "pkcs8" }) };
}
