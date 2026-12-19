import { Agent } from "undici";

const managed = new Set([
  "api.layerv.ai", "api.layerv.xyz", "getqurllink.layerv.ai", "getqurllink.layerv.xyz",
  "preview.layerv.ai", "preview.layerv.xyz",
]);
const dispatcher = new Agent({ connect: { minVersion: "TLSv1.3", ecdhCurve: "X25519MLKEM768" } });

// Restrict only LayerV hosts. Preserve fetch injection for local tests and
// leave customer-origin networking to the caller.
export const managedFetch: typeof fetch = (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (!managed.has(url.hostname.replace(/\.$/, ""))) return globalThis.fetch(input, init);
  if (url.protocol !== "https:") return Promise.reject(new Error("Managed API requires HTTPS"));
  const options = { ...init, dispatcher };
  return globalThis.fetch(input, options);
};
