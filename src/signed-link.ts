import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { RelayAllowlist, TrustStore, verifyQurlV2CleanupLink } from "@layervai/nhp-js-agent/portal";

// Public pins from each deployment's qurl-link/browser-config. Never take
// the issuer, relay, or browser origin from an unverified link.
const production = {
  version: 1,
  origin: "https://qurl.link",
  relay: "relay.layerv.ai",
  keys: {
    "qurl-issuer-prod-2026-08":
      "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEPCQQZPW-vYK6r1CsCsIDNtHtE_BTRkmtPy2UiAyERuDUjGTFHCadXSnG4UaX_alXUcz2SHNDZw-Sfy5Xi-4dqA",
  },
};
const sandbox = {
  version: 129,
  origin: "https://qurl.link.layerv.xyz",
  relay: "relay.qurl.link.layerv.xyz",
  keys: {
    "qurl-issuer-sandbox-2026-07":
      "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAENFdduoxTKKqu1ofCbYljF9Y-dbjYZvz424EzoO0xfmIK4sHCi8HbM7-nBb9BTXxHRFdh3dXIcSuaWBRmXxtnmw",
  },
};
export function deployment(api: string) {
  if (api === "https://api.layerv.ai") return production;
  if (api === "https://api.layerv.xyz") return sandbox;
  return undefined;
}

// qurl-go/crid v1: version, domain-separated SHA-256, big-endian CRC32C,
// unpadded lower-case base32. The agent independently checks the binding.
export function resourceCrid(key: string, version: number) {
  const digest = createHash("sha256")
    .update("NHP-QURL-CRID-V1\0")
    .update(Buffer.from(key, "base64url"))
    .digest();
  const payload = Buffer.concat([Buffer.from([version]), digest]);
  let crc = 0xffffffff;
  for (const byte of payload) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0x82f63b78 : 0);
  }
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(~crc >>> 0);
  const bits = Array.from(Buffer.concat([payload, checksum]), (b) =>
    b.toString(2).padStart(8, "0"),
  ).join("");
  return bits
    .padEnd(300, "0")
    .replace(/.{5}/g, (group) => "abcdefghijklmnopqrstuvwxyz234567"[parseInt(group, 2)]);
}

export interface SignedLink {
  crid: string;
  target_url: string;
  expires_at: string;
  redemption: "open_in_browser";
}

export async function signedLink(
  input: string,
  api: string,
  expected?: string,
): Promise<SignedLink> {
  const env = deployment(api);
  if (!env || input.length > 7000) throw Error();
  const prefix = env.origin + "/#";
  const token = input.startsWith(prefix) ? input.slice(prefix.length) : input.replace(/^#/, "");
  if (!/^qv2t1\.[A-Za-z0-9_.-]+$/.test(token)) throw Error();
  const parts = token.split(".");
  // Use only a candidate key until the agent validates the complete original
  // transport, signature, key pair, relay and CRID. No network admission here.
  const claims = JSON.parse(
    Buffer.from(parts.slice(4, 4 + Number(parts[1])).join(""), "base64url").toString(),
  );
  if (typeof claims.resource_public_key_b64 !== "string") throw Error();
  const crid = resourceCrid(claims.resource_public_key_b64, env.version);
  if (expected !== undefined && expected !== crid) throw Error();
  const target_url = prefix + token;
  await verifyQurlV2CleanupLink(target_url, {
    expectedCRID: crid,
    trustStore: await TrustStore.fromSpkiDerB64(env.keys),
    relayAllowlist: new RelayAllowlist([env.relay]),
    authServiceId: "qurl",
  });
  const now = Date.now() / 1000;
  if (now < claims.nbf || now >= claims.exp) throw Error();
  return {
    crid,
    target_url,
    expires_at: new Date(claims.exp * 1000).toISOString(),
    redemption: "open_in_browser",
  };
}
