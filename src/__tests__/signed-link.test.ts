import { Buffer } from "node:buffer";
import { generateKeyPairSync, sign } from "node:crypto";
import { it, expect, vi, afterEach } from "vitest";
import { TrustStore } from "@layervai/nhp-js-agent/portal";
import { resourceCrid, signedLink } from "../signed-link.js";
import { QURLClient } from "../client.js";
const api = "https://api.layerv.ai";
afterEach(() => vi.restoreAllMocks());

function fixture(exp = Math.floor(Date.now() / 1000) + 60) {
  const issuer = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pub = issuer.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const user = generateKeyPairSync("x25519");
  const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const claims = encode({
    v: 2,
    iss: "qurl-service",
    kid: "test",
    iat: 1,
    nbf: 1,
    exp,
    jti: "test",
    cell_id: "cell0",
    relay_url: "https://relay.layerv.ai",
    cell_public_key_b64: user.publicKey.export({ format: "jwk" }).x,
    resource_public_key_b64: pub,
    qurl_user_public_key_b64: user.publicKey.export({ format: "jwk" }).x,
  });
  const secret = encode({ qurl_user_private_key_b64: user.privateKey.export({ format: "jwk" }).d });
  // The wire requires a low-S raw P-256 signature.
  let sig: Buffer;
  do {
    sig = sign("sha256", Buffer.from("NHP-QURL-V2-ISSUER\0" + claims), {
      key: issuer.privateKey,
      dsaEncoding: "ieee-p1363",
    });
  } while (
    BigInt("0x" + sig.subarray(32).toString("hex")) >
    0x7fffffff800000007fffffffffffffffde737d56d38bcf4279dce5617e3192a8n
  );
  const chunks = claims.match(/.{1,240}/g)!;
  const token = ["qv2t1", chunks.length, 1, 1, ...chunks, secret, sig.toString("base64url")].join(
    ".",
  );
  const trust = TrustStore.fromSpkiDerB64({ test: pub });
  vi.spyOn(TrustStore, "fromSpkiDerB64").mockReturnValue(trust);
  return { token, pub, crid: resourceCrid(pub, 1) };
}

it("verifies the original transport before returning the recipient link", async () => {
  const { token, crid } = fixture();
  const url = "https://qurl.link/#" + token;
  for (const input of [token, "#" + token, url]) {
    expect(await signedLink(input, api, crid)).toMatchObject({
      target_url: url,
      crid,
      redemption: "open_in_browser",
    });
  }
  for (const input of [
    "https://example.com/#" + token,
    token.slice(0, -6) + "AAAAAA",
    token.repeat(15),
  ]) {
    await expect(signedLink(input, api)).rejects.toThrow();
  }
  await expect(signedLink(token, api, "a".repeat(60))).rejects.toThrow();
});
it("rejects expired signed links", async () => {
  await expect(signedLink(fixture(100).token, api)).rejects.toThrow();
});
it("authenticates without sending the signed link to the API", async () => {
  const { token } = fixture();
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({
      data: { auth_type: "api_key", owner_id: "test", api_key: { scopes: ["qurl:read"] } },
    }),
  );
  const client = new QURLClient({ baseURL: api, apiKey: "lv_live_test" });
  await expect(client.resolveQURL({ access_token: token })).rejects.toMatchObject({
    statusCode: 403,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(fetch.mock.calls)).not.toContain(token);
});
it("maps an old public key to the same verified private resource without leaking enrollment data", async () => {
  const { pub, crid } = fixture();
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      data: {
        resource: {
          resource_id: pub,
          crid,
          status: "active",
          created_at: "now",
          expires_at: "later",
          private: true,
          consumer_access: { mode: "invite_only", version: 1 },
          allowed_passkeys: ["hidden"],
        },
        qurls: [],
      },
    }),
  );
  const c = new QURLClient({ baseURL: api, apiKey: "lv_live_test" });
  for (const id of [pub, crid]) {
    const { data } = await c.getQURL(id);
    expect(data).toMatchObject({
      crid,
      private: true,
      consumer_access: { mode: "invite_only" },
      qurls: [],
    });
    expect(data).not.toHaveProperty("allowed_passkeys");
  }
  expect(fetch.mock.calls.every(([url]) => String(url).endsWith("/v1/resources/" + crid))).toBe(
    true,
  );
});

it("verifies an authorized fragment and never submits its secret to /resolve", async () => {
  const { token, crid } = fixture();
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () =>
      Response.json({
        data: { auth_type: "api_key", owner_id: "test", api_key: { scopes: ["qurl:resolve"] } },
      }),
    );
  const c = new QURLClient({ baseURL: api, apiKey: "lv_live_test" });
  const { data } = await c.resolveQURL({ access_token: token, crid });
  expect(data).toMatchObject({
    crid,
    redemption: "open_in_browser",
    target_url: "https://qurl.link/#" + token,
  });
  await expect(c.resolveQURL({ access_token: token + "x" })).rejects.toMatchObject({
    code: "invalid_link",
  });
  expect(fetch.mock.calls.every(([url]) => String(url).endsWith("/v1/me"))).toBe(true);
  expect(JSON.stringify(fetch.mock.calls)).not.toContain(token);
});
