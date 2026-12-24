import "reflect-metadata";
import {
  randomBytes,
  createPublicKey,
  verify,
  X509Certificate,
} from "node:crypto";
import { open, readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import {
  BasicConstraintsExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  X509CertificateGenerator,
} from "@peculiar/x509";
import {
  applicationCertificateProof,
  deviceCertificateProof,
  id,
} from "@harness-dock/protocol";
import { z } from "zod";
import type { ServerConfig } from "./config.ts";

function publicPoint(encoded: string) {
  if (!/^[A-Za-z0-9_-]{87}$/.test(encoded))
    throw new Error("invalid_public_key");
  const point = Buffer.from(encoded, "base64url");
  if (point[0] !== 4 || point.toString("base64url") !== encoded)
    throw new Error("invalid_public_key");
  return createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
  });
}
const bindingPath = (root: string, node: string, binding: string) =>
  join(root, `device-${node}-${binding}.pub`);

// One exclusive registration per administrator-issued generation, even across invitations.
export async function bindDevice(
  root: string,
  node: string,
  binding: string,
  point: string,
) {
  try {
    publicPoint(point);
  } catch {
    throw new Error("invitation_unavailable");
  }
  const file = await open(bindingPath(root, node, binding), "wx", 0o600).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new Error("invitation_unavailable");
      throw error;
    },
  );
  try {
    await file.writeFile(point);
    await file.sync();
  } finally {
    await file.close();
  }
  const dir = await open(root, "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

const proofRequest = z.strictObject({
  nodeId: id,
  bindingId: id,
  challenge: z.hex().length(64),
  sessionKey: z.string().length(87),
  signature: z.base64url().length(86),
});
const challengeRequest = z.strictObject({ nodeId: id, bindingId: id });
const keyAlgorithm = { name: "ECDSA", namedCurve: "P-256" };

// Short-lived, single-use leaf pins. A restart invalidates all outstanding challenges
// and pins. The hardware signing key is the only persistent device credential.
export class SessionCertificates {
  private readonly challenges = new Map<
    string,
    { nodeId: string; expires: number }
  >();
  private readonly leaves = new Map<
    string,
    { cert: string; expires: number }
  >();
  private readonly signer = crypto.subtle.generateKey(keyAlgorithm, false, [
    "sign",
    "verify",
  ]);
  constructor(
    private readonly config: ServerConfig,
    private readonly root: string,
    private readonly role: "application" | "device" = "device",
  ) {
    if (role === "application")
      for (const client of config.clients) publicPoint(client.publicKey!);
  }

  accept(nodeId: string, request: IncomingMessage) {
    const leaf = this.leaves.get(nodeId);
    if (!leaf || leaf.expires <= Date.now()) return false;
    try {
      let cert: string;
      if (request.socket instanceof TLSSocket) {
        const peer = request.socket.getPeerX509Certificate();
        if (!peer) return false;
        cert = peer.toString();
      } else {
        const header = request.headers["x-dock-mtls"];
        const prefix = this.config.proxyProof + ":";
        if (
          !this.config.proxyProof ||
          request.socket.remoteAddress !== "127.0.0.1" ||
          typeof header !== "string" ||
          !header.startsWith(prefix)
        )
          return false;
        cert = decodeURIComponent(header.slice(prefix.length));
      }
      if (cert.trim() !== leaf.cert.trim()) return false;
      this.leaves.delete(nodeId);
      return true;
    } catch {
      return false;
    }
  }

  private async issue(input: unknown) {
    // Separate challenge stores, domain-separated signatures and independent
    // one-use leaf stores prevent a device from acting as its application.
    const application = this.role === "application";
    if (application) {
      const { clientId, ...rest } = z
        .object({ clientId: id })
        .passthrough()
        .parse(input);
      if ("nodeId" in rest) throw new Error("invalid_application_challenge");
      input = { ...rest, nodeId: clientId };
    }
    const parsed = challengeRequest.safeParse(input);
    const proof = parsed.success ? undefined : proofRequest.parse(input);
    const { nodeId, bindingId } = parsed.data ?? proof!;
    const node = application
      ? this.config.clients.find(
          (c) => c.clientId === nodeId && c.bindingId === bindingId,
        )
      : this.config.nodes.find(
          (n) => n.nodeId === nodeId && n.bindingId === bindingId,
        );
    if (!node) throw new Error("not_bound");
    const now = Date.now();
    if (!proof) {
      for (const [key, current] of this.challenges)
        if (current.expires <= now) this.challenges.delete(key);
      if (this.challenges.size >= 1024) throw new Error("busy");
      const challenge = randomBytes(32).toString("hex");
      this.challenges.set(challenge, { nodeId, expires: now + 60000 });
      return { challenge };
    }
    const { challenge, sessionKey, signature } = proof;
    const active = this.challenges.get(challenge);
    if (!active || active.nodeId !== nodeId || active.expires <= now)
      throw new Error("expired");
    this.challenges.delete(challenge);
    const point =
      "publicKey" in node && node.publicKey
        ? node.publicKey
        : await readFile(bindingPath(this.root, nodeId, bindingId), "utf8");
    if (
      !verify(
        "sha256",
        (application ? applicationCertificateProof : deviceCertificateProof)(
          nodeId,
          bindingId,
          challenge,
          sessionKey,
        ),
        { key: publicPoint(point), dsaEncoding: "ieee-p1363" },
        Buffer.from(signature, "base64url"),
      )
    )
      throw new Error("unauthorized");
    publicPoint(sessionKey);
    const publicKey = await crypto.subtle.importKey(
      "raw",
      Buffer.from(sessionKey, "base64url"),
      keyAlgorithm,
      true,
      ["verify"],
    );
    const expires = now + 120000;
    const leaf = await X509CertificateGenerator.create({
      subject: "CN=" + nodeId,
      issuer: "CN=Harness Dock Session",
      serialNumber: randomBytes(16).toString("hex"),
      notBefore: new Date(now - 30000),
      notAfter: new Date(expires),
      signingKey: (await this.signer).privateKey,
      publicKey,
      extensions: [
        new BasicConstraintsExtension(false, undefined, true),
        new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
        new ExtendedKeyUsageExtension([ExtendedKeyUsage.clientAuth]),
      ],
    });
    const cert = new X509Certificate(leaf.toString("pem")).toString();
    this.leaves.set(nodeId, { cert, expires });
    return { cert };
  }
  async serve(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("cache-control", "no-store");
    if (
      req.method !== "POST" ||
      req.headers.origin ||
      req.headers["content-type"] !== "application/json"
    )
      return void res.writeHead(403).end();
    req.setTimeout(10000, () => req.destroy());
    try {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > 2048)
          return void res.writeHead(413).end();
      }
      const result = await this.issue(JSON.parse(body));
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(result));
    } catch {
      res.writeHead(403).end();
    }
  }
}
