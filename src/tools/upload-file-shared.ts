import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { hasIssuerPins, verifyManagedIssuance } from "@layervai/qurl";
import { managedFetch } from "../managed-fetch.js";
import { MCP_CLIENT_PRODUCT } from "../client-product.js";
import { Buffer } from "node:buffer";
import { basename, extname } from "node:path";
import {
  getRequestMaxUploadFileDataBytes,
  getRequestQurlApiKey,
  getRequestQurlConnectorUrl,
  markRequestCredentialValidated,
} from "../auth/request-context.js";
import { MISSING_API_KEY_MESSAGE, QURLAPIError } from "../client.js";
import { isLoopbackHostname, loadRuntimeConfig, normalizeServiceBaseUrl } from "../config.js";
import { formatErrorForLog } from "../logging.js";
import { flattenControlCharacters, isControlCodePoint } from "../text.js";
import { RESOURCE_ID_PATTERN } from "./_shared.js";
import {
  MAX_EXPIRY_MS,
  MAX_SESSION_MS,
  MIN_EXPIRY_MS,
  MIN_SESSION_MS,
  parseDurationMs,
} from "./duration.js";
import { DEFAULT_UPLOAD_EXPIRES_IN, type UploadMintOptionsInput } from "./upload-mint-options.js";

export type UploadMintOptions = Pick<
  UploadMintOptionsInput,
  "expires_in" | "one_time_use" | "session_duration"
>;

export const supportedMimeTypes = [
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_IEND_CHUNK = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);
const PDF_EOF_MARKER = Buffer.from("%%EOF", "ascii");

export const mimeTypeByExtension = new Map<string, (typeof supportedMimeTypes)[number]>([
  [".gif", "image/gif"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".pdf", "application/pdf"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);

type ConnectorUploadResponse = {
  resource_id: string;
};

export type ConnectorConfig = {
  apiKey: string;
  uploadUrl: string;
  linkHosts?: readonly string[];
};

export function getConnectorConfig(allowServerApiKeyFallback = false): ConnectorConfig {
  let runtimeConfig: ReturnType<typeof loadRuntimeConfig> | undefined;
  const getRuntimeConfig = () => (runtimeConfig ??= loadRuntimeConfig());
  const serverApiKey = allowServerApiKeyFallback
    ? (process.env.QURL_API_KEY?.trim() ?? getRuntimeConfig().qurlApiKey)
    : undefined;
  const apiKey = getRequestQurlApiKey() ?? serverApiKey ?? "";
  if (!apiKey) {
    throw new QURLAPIError(0, "missing_api_key", MISSING_API_KEY_MESSAGE);
  }

  const connectorURL =
    getRequestQurlConnectorUrl() ??
    process.env.QURL_CONNECTOR_URL?.trim() ??
    getRuntimeConfig().defaultQurlConnectorUrl ??
    "";
  if (!connectorURL) {
    throw new QURLAPIError(
      0,
      "missing_connector_url",
      "QURL_CONNECTOR_URL is not set. Set it in the MCP server environment or runtime config to enable file uploads.",
    );
  }

  // Validate operator configuration during preflight, before callers decode
  // or read a potentially large upload payload. getConnectorUploadUrl already
  // guarantees the /api/upload suffix the mint route derives from.
  const uploadUrl = getConnectorUploadUrl(connectorURL);

  const linkHosts = getRuntimeConfig().linkHosts;
  return { apiKey, uploadUrl, ...(linkHosts ? { linkHosts } : {}) };
}

export function getConnectorUploadUrl(connectorURL: string): string {
  let connectorBaseUrl: URL;
  try {
    connectorBaseUrl = new URL(normalizeServiceBaseUrl(connectorURL, "QURL_CONNECTOR_URL", true));
  } catch (error) {
    throw new QURLAPIError(
      0,
      "invalid_connector_url",
      error instanceof Error ? error.message : "QURL_CONNECTOR_URL must be a valid absolute URL.",
    );
  }

  const basePath = connectorBaseUrl.pathname.replace(/\/$/, "");
  const containsAmbiguousUploadRoute =
    /(?:^|\/)(?:api\/)?upload(?:\/|$)/.test(basePath) && !basePath.endsWith("/api/upload");
  if (containsAmbiguousUploadRoute) {
    throw new QURLAPIError(
      0,
      "invalid_connector_url",
      "QURL_CONNECTOR_URL must be a connector service base URL or end exactly with /api/upload.",
    );
  }
  connectorBaseUrl.pathname = basePath.endsWith("/api/upload")
    ? basePath
    : `${basePath}/api/upload`;
  return connectorBaseUrl.toString();
}

export function normalizeFileName(input: string) {
  const name = basename(input.replaceAll("\\", "/")).trim();
  if (!name || name === "." || name === "..") {
    throw new Error("file_name must not be empty");
  }
  const hasControlCharacter = [...name].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return isControlCodePoint(codePoint);
  });
  if (Buffer.byteLength(name, "utf8") > 255 || hasControlCharacter) {
    throw new Error("file_name must be at most 255 UTF-8 bytes and contain no control characters");
  }
  return name;
}

export function inferContentType(filePath: string) {
  return mimeTypeByExtension.get(extname(filePath).toLowerCase());
}

export function getMaxUploadFileBytes(): number {
  const requestScoped = getRequestMaxUploadFileDataBytes();
  if (requestScoped !== undefined) return requestScoped;
  return loadRuntimeConfig().maxUploadFileDataBytes;
}

export function validateFileNameContentType(fileName: string, contentType: string): void {
  const inferred = inferContentType(fileName);
  if (!inferred) {
    throw new Error(
      "file_name must include a basename and supported PDF or raster image extension (for example, image.png); content_type does not replace the required filename extension.",
    );
  }
  if (inferred !== contentType) {
    throw new Error(`content_type ${contentType} does not match the filename extension.`);
  }
}

export function validateFileSignature(fileData: Uint8Array, contentType: string): void {
  const bytes =
    fileData.buffer instanceof ArrayBuffer
      ? Buffer.from(fileData.buffer, fileData.byteOffset, fileData.byteLength)
      : Buffer.from(fileData);
  // latin1 preserves byte values exactly; Node's ascii decoder masks the high
  // bit and would let non-ASCII bytes impersonate an ASCII magic header.
  // These are bounded type-confusion guards rather than full decoders. Start
  // and end framing rejects bytes appended after a terminal marker, but JPEG
  // and GIF internals and PNG chunk integrity are not parsed; downstream
  // connector validation and nosniff delivery remain the authoritative content
  // boundary.
  const ascii = (start: number, end: number) => bytes.subarray(start, end).toString("latin1");
  const hasPdfTrailer = (): boolean => {
    const pdfEofIndex = bytes.lastIndexOf(PDF_EOF_MARKER);
    return (
      pdfEofIndex >= 0 &&
      bytes
        .subarray(pdfEofIndex + PDF_EOF_MARKER.length)
        .every((byte) => byte === 9 || byte === 10 || byte === 12 || byte === 13 || byte === 32)
    );
  };
  const valid =
    (contentType === "application/pdf" && ascii(0, 5) === "%PDF-" && hasPdfTrailer()) ||
    (contentType === "image/png" &&
      bytes.length >= PNG_SIGNATURE.length + PNG_IEND_CHUNK.length &&
      bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) &&
      bytes.subarray(-PNG_IEND_CHUNK.length).equals(PNG_IEND_CHUNK)) ||
    (contentType === "image/jpeg" &&
      bytes.length >= 6 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff &&
      bytes[bytes.length - 2] === 0xff &&
      bytes[bytes.length - 1] === 0xd9) ||
    (contentType === "image/gif" &&
      ["GIF87a", "GIF89a"].includes(ascii(0, 6)) &&
      bytes[bytes.length - 1] === 0x3b) ||
    (contentType === "image/webp" &&
      bytes.length >= 16 &&
      ascii(0, 4) === "RIFF" &&
      // WebP requires RIFF size + 8 to equal the complete file size. Reject
      // trailing bytes deliberately so a valid prefix cannot bless a polyglot.
      bytes.readUInt32LE(4) + 8 === bytes.length &&
      ascii(8, 12) === "WEBP" &&
      ["VP8 ", "VP8L", "VP8X"].includes(ascii(12, 16)));
  if (!valid) {
    throw new Error(`File content does not match declared content_type ${contentType}.`);
  }
}

/**
 * Parse JSON response body safely, returning undefined on parse failure.
 */
function parseJsonBody(raw: string): unknown {
  try {
    return raw ? (JSON.parse(raw) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

function extractConnectorError(
  parsed: unknown,
  defaultCode: string,
): {
  code: string;
  detail?: string;
  type?: string;
  instance?: string;
} {
  const body =
    typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const nestedError =
    typeof body.error === "object" && body.error !== null
      ? (body.error as Record<string, unknown>)
      : {};
  const stringField = (record: Record<string, unknown>, field: string): string | undefined => {
    const value = record[field];
    return typeof value === "string" ? value : undefined;
  };
  return {
    code: stringField(nestedError, "code") ?? stringField(body, "code") ?? defaultCode,
    detail:
      stringField(nestedError, "detail") ??
      stringField(nestedError, "message") ??
      stringField(body, "detail") ??
      stringField(body, "message") ??
      // The connector's gin handlers answer {"error": "<text>"}. On the upload
      // path this bounded, flattened text reaches the caller on purpose (the
      // operator-run connector's reason, e.g. a size limit); the mint path keeps
      // it in the operator log because its caller message is rebuilt.
      stringField(body, "error"),
    type: stringField(nestedError, "type"),
    instance: stringField(nestedError, "instance"),
  };
}

/**
 * Throw a QURLAPIError from a failed connector response.
 */
function throwConnectorError(
  response: Response,
  parsed: unknown,
  requestId?: string,
  defaultCode = "connector_upload_failed",
): never {
  const { code, detail, type, instance } = extractConnectorError(parsed, defaultCode);
  const safeDetail = detail ? sanitizeConnectorDetail(detail) : undefined;
  throw new QURLAPIError(
    response.status,
    // Namespaced so a connector cannot pose as a local condition (e.g. its own
    // "missing_api_key" being rendered as this server's missing-key guidance).
    code.startsWith("connector_") ? code : `connector_${code}`,
    // Quoted and attributed: this text is third-party data in the caller's context.
    safeDetail
      ? `Connector reported (HTTP ${response.status}): "${safeDetail}"`
      : `Connector request failed with HTTP ${response.status}`,
    type,
    instance,
    requestId,
  );
}

/**
 * Extract the raw resource_id field from a connector success response.
 * Handles both `{ resource_id }` and `{ data: { resource_id } }` shapes.
 */
function extractResourceId(parsed: unknown): unknown {
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }

  // Direct shape: { resource_id: string }
  if ("resource_id" in parsed) {
    return parsed.resource_id;
  }

  // Wrapped shape: { data: { resource_id: string } }
  if (
    "data" in parsed &&
    typeof parsed.data === "object" &&
    parsed.data !== null &&
    "resource_id" in parsed.data
  ) {
    return parsed.data.resource_id;
  }

  return undefined;
}

async function readConnectorResponseBody(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > 64 * 1024) {
      await reader.cancel();
      // Keep an error status (e.g. a proxy's HTML 502) so it is still reported.
      throw new QURLAPIError(
        response.ok ? 0 : response.status,
        "connector_response_too_large",
        "Connector response exceeded the 64 KiB limit.",
      );
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readConnectorJson(
  response: Response,
  nonJsonMessage: string,
): Promise<{ parsed: unknown; requestId?: string }> {
  const requestId = response.headers.get("x-request-id") ?? undefined;
  const raw = await readConnectorResponseBody(response);
  const contentType = response.headers.get("content-type")?.toLowerCase();
  if (response.ok && contentType && !contentType.includes("json")) {
    throw new QURLAPIError(
      0,
      "unexpected_response",
      nonJsonMessage,
      undefined,
      undefined,
      requestId,
    );
  }
  return { parsed: parseJsonBody(raw), requestId };
}

/**
 * Process connector response and extract resource_id.
 * Throws QURLAPIError on failure or missing resource_id.
 */
async function processConnectorResponse(
  response: Response,
  endpoint: string,
): Promise<ConnectorUploadResponse> {
  const { parsed, requestId } = await readConnectorJson(
    response,
    "Connector upload succeeded with a non-JSON response.",
  );

  if (!response.ok) {
    throwConnectorError(response, parsed, requestId);
  }

  const resourceId = extractResourceId(parsed);
  if (resourceId === undefined) {
    throw new QURLAPIError(
      0,
      "unexpected_response",
      "Connector upload succeeded but did not return a resource_id.",
      undefined,
      undefined,
      requestId,
    );
  }
  if (typeof resourceId !== "string" || !RESOURCE_ID_PATTERN.test(resourceId)) {
    throw new QURLAPIError(
      0,
      "invalid_resource_id",
      "Connector upload returned a resource_id with an invalid format.",
      undefined,
      undefined,
      requestId,
    );
  }

  if (hasIssuerPins(endpoint)) {
    try {
      await verifyManagedIssuance(endpoint, parsed, ml_dsa65.verify, resourceId);
    } catch {
      throw new QURLAPIError(
        0,
        "unexpected_response",
        "File proof failed. Check upload before retrying.",
      );
    }
  }
  return { resource_id: resourceId };
}

// getConnectorUploadUrl guarantees the /api/upload suffix; the mint route is
// its sibling. Fail loudly rather than POST a mint body at the upload route.
function assertConnectorMintable(uploadUrl: string): void {
  if (!new URL(uploadUrl).pathname.endsWith("/api/upload")) {
    throw new QURLAPIError(
      0,
      "invalid_connector_url",
      "Connector upload URL must end with /api/upload.",
    );
  }
}

function connectorMintUrl(uploadUrl: string, resourceId: string): string {
  assertConnectorMintable(uploadUrl);
  const url = new URL(uploadUrl);
  url.pathname = `${url.pathname.slice(0, -"/api/upload".length)}/api/mint_link/${encodeURIComponent(resourceId)}`;
  return url.toString();
}

const MAX_LINK_LENGTH = 8192;
const DISALLOWED_LINK_HOST = "a link outside the configured host allowlist";

// Why a minted link cannot be returned, or undefined when it can. The link
// carries an access token and may be emailed, so never plain HTTP, except from
// a loopback development connector: the same exception the connector URL
// itself gets in normalizeServiceBaseUrl. The host is not pinned by default:
// connector-minted links are served from the qURL link domain, not the
// connector's own host, and the operator-configured connector is already
// trusted with the file and the bearer.
function linkProblem(
  entry: Record<string, unknown>,
  connectorIsLoopback: boolean,
  linkHosts?: readonly string[],
) {
  const value = entry.qurl_link;
  if (typeof value !== "string") return "no usable link";
  if (value.length > MAX_LINK_LENGTH) return "an oversized link";
  // The URL parser silently strips tab/CR/LF, so control characters are
  // refused here rather than returned inside a link that parsed cleanly.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return "a link with control characters";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "an unparsable link";
  }
  const deliverable =
    url.protocol === "https:" ||
    (url.protocol === "http:" && connectorIsLoopback && isLoopbackHostname(url.hostname));
  if (!deliverable) {
    return url.protocol === "http:" ? "a non-HTTPS link" : "a non-HTTP(S) link";
  }
  if (linkHosts && !linkHosts.includes(url.hostname.toLowerCase())) return DISALLOWED_LINK_HOST;
  // An expiry already past by this host's clock is not refused: if this clock
  // runs ahead, the link is still good, and refusing would discard the only
  // possibly live link. It is returned with a flag.
  return undefined;
}

type MintedLink = { qurl_id?: string; qurl_link: string; expires_at?: unknown };

// Every link in a mint response is live and cannot be revoked from this server,
// so operator logs name all of them (bounded and flattened; the IDs are untrusted).
// Operator-log only (never the caller), so the cap is generous: these links
// are live and unrevocable here, and the log is where cleanup starts.
const LOGGED_LINK_LIMIT = 100;

function sanitizeConnectorDetail(detail: string): string {
  // Slice first: flattening the whole (up to 64 KiB) body only to keep 1 KiB is waste.
  return flattenControlCharacters(detail.slice(0, 4096)).replace(/\s+/g, " ").trim().slice(0, 1024);
}

function describeLinks(links: unknown): string {
  if (!Array.isArray(links) || links.length === 0) return "none";
  const shown = links
    .slice(0, LOGGED_LINK_LIMIT)
    .map((entry: unknown) => {
      const id = (entry as { qurl_id?: unknown } | null)?.qurl_id;
      return typeof id === "string"
        ? flattenControlCharacters(id.slice(0, 256)).slice(0, 64)
        : "(no qurl_id)";
    })
    .join(", ");
  return links.length > LOGGED_LINK_LIMIT
    ? `${shown} (+${links.length - LOGGED_LINK_LIMIT} more)`
    : shown;
}

function reportedLinkIds(links: unknown): string[] {
  return (Array.isArray(links) ? links : [])
    .map((entry: unknown) => (entry as { qurl_id?: unknown } | null)?.qurl_id)
    .filter((id): id is string => typeof id === "string" && id.length > 0)
    .map((id) => flattenControlCharacters(id.slice(0, 256)).slice(0, 64));
}

/** The single link the connector minted, or why its response is unusable. */
function isPastExpiry(expiresAt: unknown): boolean {
  return typeof expiresAt === "string" && Date.parse(expiresAt) <= Date.now();
}

// Clock skew can make a live link look expired. Count every link-shaped entry.
function isPossiblyLiveLink(entry: unknown): boolean {
  const link = entry as { qurl_link?: unknown; qurl_id?: unknown } | null;
  const parsable = (value: unknown) =>
    typeof value === "string" && value.length <= MAX_LINK_LENGTH && URL.canParse(value);
  // Real evidence of a minted token: a non-empty ID, or a link that parses.
  const hasId = typeof link?.qurl_id === "string" && link.qurl_id.length > 0;
  return hasId || parsable(link?.qurl_link);
}

function mintedLinkFrom(
  parsed: unknown,
  connectorUploadUrl: string,
  linkHosts?: readonly string[],
):
  | { link: MintedLink; others: unknown[]; extraCount: number; extraQurlIds: string[] }
  | { problem: string; code?: "connector_link_host_not_allowed" } {
  const links = (parsed as { links?: unknown } | undefined)?.links;
  const entries = (Array.isArray(links) ? links : []).map(
    (entry: unknown) =>
      (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>,
  );
  // Use the first deliverable link rather than strictly index 0: a malformed
  // first entry must not discard a good one or hide a possibly live link.
  // The qurl_id is informational here (it may belong to the connector's
  // resource), so an unexpected or missing ID does not make a working link unusable.
  const connectorIsLoopback = isLoopbackHostname(new URL(connectorUploadUrl).hostname);
  const reasonFor = (entry: Record<string, unknown>) =>
    linkProblem(entry, connectorIsLoopback, linkHosts);
  const problems = entries.map(reasonFor);
  // Prefer a deliverable link that is not already past; fall back to any.
  const firstDeliverable = problems.indexOf(undefined);
  const unexpired = entries.findIndex(
    (entry, i) => problems[i] === undefined && !isPastExpiry(entry.expires_at),
  );
  const index = unexpired === -1 ? firstDeliverable : unexpired;
  if (index === -1) {
    const reasons = [...new Set(problems)].join(", ");
    const reason = reasons || "no usable link";
    return {
      problem: `Connector mint returned ${reason} (links: ${describeLinks(links)}).`,
      ...(problems.includes(DISALLOWED_LINK_HOST)
        ? { code: "connector_link_host_not_allowed" as const }
        : {}),
    };
  }
  const chosen = entries[index];
  // Count all possibly live extras; the local clock cannot prove expiry.
  const others = entries.filter((entry, other) => other !== index && isPossiblyLiveLink(entry));
  return {
    link: {
      // Untrusted: bounded and flattened before it reaches the caller or email.
      ...(typeof chosen.qurl_id === "string" && chosen.qurl_id
        ? { qurl_id: flattenControlCharacters(chosen.qurl_id).slice(0, 64) }
        : {}),
      qurl_link: chosen.qurl_link as string,
      expires_at: chosen.expires_at,
    },
    others,
    extraCount: others.length,
    extraQurlIds: reportedLinkIds(others).slice(0, 10),
  };
}

export async function mintUploadedFile(
  connectorConfig: ConnectorConfig,
  resourceId: string,
  file: { name: string; contentType: string; sizeBytes: number },
  input: UploadMintOptions,
) {
  return {
    ...(await mintUploadedFileLink(connectorConfig, resourceId, input)),
    file_name: file.name,
    content_type: file.contentType,
    size_bytes: file.sizeBytes,
  };
}

/**
 * Contract: qurl-s3-connector internal/handler/handler.go MintLink (route in
 * main.go's uploader mode) takes { n, one_time_use, expires_at, session_duration }
 * and passes one_time_use and session_duration to qurl-service's mint in both
 * legacy and render-at-mint modes. Drift is tracked with #282.
 *
 * Mint the recipient link through the connector's `/api/mint_link`, the only
 * link the connector serves for an upload. The upload resource's own target is
 * not a viewable page in the connector's tunnel mode (its per-upload qURL is
 * never shared there), so minting on it with qurl-service yields a link that
 * opens to a 404.
 */
export async function mintUploadedFileLink(
  connectorConfig: ConnectorConfig,
  resourceId: string,
  input: UploadMintOptions,
) {
  let requestedExpiresAt: string | undefined;
  let requestSent = false;
  let minted: MintedLink;
  let extraCount = 0;
  let liveQurlIds: string[] = [];
  let liveLinkCount = 0;
  let extraQurlIds: string[] = [];
  try {
    // Upload links cannot be revoked from here (#281), so never leave the
    // lifetime to the connector's default: 24h, as create_qurl's API default.
    const expiresIn = input.expires_in || DEFAULT_UPLOAD_EXPIRES_IN;
    const expiresInMs = parseDurationMs(expiresIn);
    if (expiresInMs === undefined || expiresInMs < MIN_EXPIRY_MS || expiresInMs > MAX_EXPIRY_MS) {
      throw new QURLAPIError(0, "invalid_expires_in", `Unsupported duration: ${expiresIn}`);
    }
    // The connector requires whole seconds in Go duration syntax (no d/w units).
    // Check direct callers too, then normalize accepted day/week input below.
    const sessionMs = input.session_duration ? parseDurationMs(input.session_duration) : undefined;
    if (
      input.session_duration &&
      (sessionMs === undefined ||
        sessionMs < MIN_SESSION_MS ||
        sessionMs > MAX_SESSION_MS ||
        sessionMs % 1000 !== 0)
    ) {
      throw new QURLAPIError(
        0,
        "invalid_session_duration",
        `Unsupported duration: ${input.session_duration}`,
      );
    }
    // The connector's mint contract takes an absolute expires_at, so the
    // relative expires_in is anchored to this host's clock.
    requestedExpiresAt = new Date(Date.now() + expiresInMs).toISOString();
    const body = {
      n: 1,
      one_time_use: input.one_time_use ?? true,
      expires_at: requestedExpiresAt,
      ...(sessionMs !== undefined ? { session_duration: `${sessionMs / 1000}s` } : {}),
    };
    const mintUrl = connectorMintUrl(connectorConfig.uploadUrl, resourceId);
    requestSent = true;
    const response = await fetchConnector(mintUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${connectorConfig.apiKey}`,
        "User-Agent": MCP_CLIENT_PRODUCT,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const { parsed, requestId } = await readConnectorJson(
      response,
      "Connector mint returned a non-JSON response.",
    );
    const unexpected = (message: string) =>
      new QURLAPIError(0, "unexpected_response", message, undefined, undefined, requestId);
    // Any link in a failed response is live and unrevocable here; report it.
    const responseLinks = (parsed as { links?: unknown } | undefined)?.links;
    // Counted apart from IDs (a live link may come back without a qurl_id),
    // and both over live entries only, so the IDs never outnumber the count.
    const liveEntries = (Array.isArray(responseLinks) ? responseLinks : []).filter(
      isPossiblyLiveLink,
    );
    liveQurlIds = reportedLinkIds(liveEntries).slice(0, 10);
    liveLinkCount = liveEntries.length;
    if (!response.ok) throwConnectorError(response, parsed, requestId, "connector_mint_failed");
    if ((parsed as { success?: unknown } | undefined)?.success === false) {
      const { detail } = extractConnectorError(parsed, "connector_mint_failed");
      const reason = detail ? `: ${sanitizeConnectorDetail(detail)}` : "";
      throw unexpected(`Connector mint reported failure${reason}.`);
    }
    if (hasIssuerPins(mintUrl)) {
      for (const entry of liveEntries) {
        try {
          await verifyManagedIssuance(mintUrl, entry, ml_dsa65.verify);
        } catch {
          throw unexpected("Connector issuer verification failed.");
        }
      }
    }
    const result = mintedLinkFrom(parsed, connectorConfig.uploadUrl, connectorConfig.linkHosts);
    if ("problem" in result) {
      if (result.code) throw new QURLAPIError(0, result.code, result.problem);
      throw unexpected(result.problem);
    }
    // A deliverable mint means qurl-service accepted the forwarded bearer via
    // the operator-configured connector: the same evidence, under the same
    // trust assumption, as a successful direct API call (see QURLClient.call).
    // The connector checks a non-empty caller bearer against qurl-service
    // before minting (ConfirmResourceAccess in tunnel mode, the caller's own
    // mint in legacy mode). The upload alone does not promote: it is the mint
    // that provably reaches qURL.
    markRequestCredentialValidated();
    if (result.extraCount > 0) {
      // n: 1 was requested; extra links are live, so report them, not just log.
      console.error(
        `Connector returned ${result.extraCount} additional possibly live links for ${resourceId}; returning one ` +
          `(links: ${describeLinks([result.link, ...result.others])})`,
      );
    }
    minted = result.link;
    extraCount = result.extraCount;
    extraQurlIds = result.extraQurlIds;
  } catch (error) {
    if ((error as { neverConnected?: boolean } | null)?.neverConnected) requestSent = false;
    // Keep the original mint failure visible; no stored file is deleted here.
    console.error(
      `Connector link mint failed for resource ${resourceId}; stored files were not deleted ` +
        `(requested expires_at=${requestedExpiresAt ?? "connector default"}; ${formatErrorForLog(error)})`,
    );
    throw new QURLAPIError(
      error instanceof QURLAPIError ? error.statusCode : 0,
      "upload_mint_failed",
      `File link creation failed` +
        (error instanceof QURLAPIError && error.code === "connector_link_host_not_allowed"
          ? ": the connector link host is not permitted by QURL_LINK_HOSTS/linkHosts"
          : "") +
        (error instanceof QURLAPIError && error.statusCode > 0
          ? ` (connector responded HTTP ${error.statusCode})`
          : "") +
        `. Resource ID: ${resourceId}. ` +
        "This tool does not delete stored files. Do not upload another copy or retry minting automatically. " +
        "Tell the user and ask before minting a replacement; the user must check for any prior live link first." +
        (liveLinkCount > 0
          ? ` The connector reported ${liveLinkCount} possibly live link(s) this server refused to return` +
            (liveQurlIds.length > 0
              ? `: ${liveQurlIds.join(", ")}` +
                (liveLinkCount > liveQurlIds.length ? " (IDs listed may be incomplete)" : "")
              : " (the connector reported no IDs for them)") +
            "; tell the user."
          : requestSent
            ? " If the request failed after reaching the connector, a link may already have been minted; check the connector before sharing a replacement."
            : ""),
    );
  }

  // Normalized so the reported (and emailed) expiry is always ISO 8601 or absent.
  const confirmedExpiresAt =
    typeof minted.expires_at === "string" && !Number.isNaN(Date.parse(minted.expires_at))
      ? new Date(minted.expires_at).toISOString()
      : undefined;
  // Small fixed tolerance for the connector's whole-second rounding and the
  // round trip; any real clamp, even of a 1m link, is flagged.
  const driftMs = confirmedExpiresAt
    ? Date.parse(confirmedExpiresAt) - Date.parse(requestedExpiresAt)
    : 0;
  const driftsFromRequest = Math.abs(driftMs) > 5_000;
  // The dangerous direction for a link that cannot be revoked here: it lives longer.
  const outlivesRequest = driftMs > 5_000;
  if (driftsFromRequest) {
    // A clamp or host clock skew changed the link's lifetime; make it visible.
    console.error(
      `Connector link ${minted.qurl_id ?? "(no qurl_id)"} expires at ${confirmedExpiresAt}, not the requested ${requestedExpiresAt}`,
    );
  }

  return {
    resource_id: resourceId,
    ...(minted.qurl_id ? { qurl_id: minted.qurl_id } : {}),
    qurl_link: minted.qurl_link,
    // Only a connector-confirmed expiry is reported as expires_at; the request
    // may have been clamped, and expires_at reaches recipients in email.
    ...(confirmedExpiresAt ? { expires_at: confirmedExpiresAt } : {}),
    requested_expires_at: requestedExpiresAt,
    ...(driftsFromRequest ? { expires_at_differs_from_request: true } : {}),
    ...(outlivesRequest ? { expires_at_later_than_requested: true } : {}),
    ...(isPastExpiry(confirmedExpiresAt) ? { expires_at_already_past: true } : {}),
    ...(!confirmedExpiresAt ? { expires_at_unconfirmed: true } : {}),
    ...(extraCount > 0
      ? {
          unexpected_extra_link_count: extraCount,
          ...(extraQurlIds.length > 0 ? { unexpected_extra_qurl_ids: extraQurlIds } : {}),
        }
      : {}),
  };
}

// Failures that prove no request reached the connector (the name or the
// connection never resolved), unlike a reset or timeout, which is ambiguous.
const NEVER_CONNECTED_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);

function connectorTransportError(error: unknown): QURLAPIError {
  const code =
    error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)
      ? "connector_timeout"
      : "connector_unreachable";
  const causeCode = ((error as { cause?: { code?: unknown } } | null)?.cause?.code ?? "") as string;
  return Object.assign(
    new QURLAPIError(
      0,
      code,
      code === "connector_timeout" ? "Connector request timed out." : "Connector request failed.",
    ),
    { neverConnected: NEVER_CONNECTED_CODES.has(causeCode) },
  );
}

async function fetchConnector(
  uploadUrl: string,
  init: NonNullable<Parameters<typeof fetch>[1]>,
): Promise<Response> {
  try {
    const url = new URL(uploadUrl);
    if (hasIssuerPins(uploadUrl)) url.searchParams.set("include_issuer_proof", "true");
    return await managedFetch(url.toString(), {
      ...init,
      redirect: "error",
      signal: globalThis.AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw connectorTransportError(error);
  }
}

export async function uploadToConnector(
  fileData: Uint8Array,
  fileName: string,
  contentType: string,
  connectorConfig: ConnectorConfig,
): Promise<ConnectorUploadResponse> {
  // Security boundary: uploadUrl comes only from operator configuration.
  // Never accept a per-request connector destination here; doing so would
  // turn the caller's forwarded qURL credential into an SSRF disclosure.
  const { apiKey, uploadUrl } = connectorConfig;
  const form = new globalThis.FormData();
  // BlobPart's DOM type excludes SharedArrayBuffer-backed views. Reuse the
  // normal ArrayBuffer view without copying; only copy the theoretical shared
  // buffer case into an ordinary Uint8Array.
  const blobData: Uint8Array<ArrayBuffer> =
    fileData.buffer instanceof ArrayBuffer
      ? new Uint8Array(fileData.buffer, fileData.byteOffset, fileData.byteLength)
      : new Uint8Array(fileData);
  form.append(
    "file",
    // lgtm[js/file-access-to-http] This tool explicitly uploads caller-provided bytes to the operator-configured connector.
    new globalThis.Blob([blobData], { type: contentType }),
    fileName,
  );
  // The standards-based FormData serializer owns Content-Disposition filename
  // quoting/escaping; never interpolate this value into a raw header.

  // lgtm[js/file-access-to-http] The validated destination and upload are the explicit behavior of this MCP tool.
  const response = await fetchConnector(uploadUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "User-Agent": MCP_CLIENT_PRODUCT,
      Accept: "application/json",
    },
    body: form, // lgtm[js/file-access-to-http]
  });

  // fetchConnector's signal remains attached while this reads the response
  // body, so a connector that stalls after sending headers is still bounded.
  try {
    return await processConnectorResponse(response, uploadUrl);
  } catch (error) {
    if (error instanceof QURLAPIError) throw error;
    throw connectorTransportError(error);
  }
}
