import { z } from "zod";
import { sanitizeLogValue } from "../logging.js";
import { emailDeliveryResultSchema } from "../email-types.js";

/**
 * Output schemas for MCP tools.
 *
 * Each schema describes the **payload** a tool's `structuredContent` carries —
 * the inner data shape, not the API envelope. The text content of every tool
 * response already serializes this same payload, so structuredContent and
 * text describe the same value in two formats.
 *
 * The MCP SDK validates `structuredContent` against the `outputSchema` we
 * register on each tool. Hosts use the schema to render structured responses,
 * and downstream agents use it to plan their call shape — so keeping these
 * aligned with the API spec at `api-spec/qurls.yaml` is part of the API spec
 * drift workflow.
 *
 * Why URLs and timestamps are plain `z.string()` (not `.url()`/`.datetime()`):
 * these schemas validate API *responses*, not user input. A tighter local
 * validator that disagrees with the server (e.g. an `https://` redirect that
 * Zod's URL parser rejects, or a timestamp Go formats slightly differently
 * from RFC 3339 strict mode) would turn a valid API response into a tool
 * error for no benefit. We trust the server on shape and use `.string()` as
 * an existence/typeof check.
 */

const resourceStatuses = ["active", "revoked", "expired", "unknown"] as const;
const tokenStatuses = ["active", "consumed", "expired", "revoked", "unknown"] as const;

const statusSignals = new Set<string>();
let statusSignalWindowStartedAt = 0;

function observeStatus(field: string, input: unknown, allowed: readonly string[]): unknown {
  if (typeof input === "string" && allowed.includes(input) && input !== "unknown") return input;
  const now = Date.now();
  if (now < statusSignalWindowStartedAt || now - statusSignalWindowStartedAt >= 60_000) {
    statusSignals.clear();
    statusSignalWindowStartedAt = now;
  }
  // Bound both warning volume and retained data during a malformed-response flood.
  if (statusSignals.size >= 100) return input;
  // Select scalar diagnostics only; malformed objects can contain credentials.
  const raw =
    typeof input === "string"
      ? JSON.stringify(input)
      : input !== null && (typeof input === "object" || typeof input === "function")
        ? "[non-scalar]"
        : String(input);
  const reason = input === "unknown" ? "wire_unknown" : "coerced";
  const signal = `[qurl-mcp] status signal field=${field} reason=${reason} input=${sanitizeLogValue(raw)}`;
  if (!statusSignals.has(signal)) {
    statusSignals.add(signal);
    console.warn(signal);
  }
  return input;
}

const accessPolicy = z
  .looseObject({
    ip_allowlist: z.array(z.string()).optional(),
    ip_denylist: z.array(z.string()).optional(),
    geo_allowlist: z.array(z.string()).optional(),
    geo_denylist: z.array(z.string()).optional(),
    user_agent_allow_regex: z.string().optional(),
    user_agent_deny_regex: z.string().optional(),
    ai_agent_policy: z
      .looseObject({
        block_all: z.boolean().optional(),
        deny_categories: z.array(z.string()).optional(),
        allow_categories: z.array(z.string()).optional(),
      })
      .optional(),
  })
  .describe("Access control policy snapshot for this token");

export const accessTokenOutputSchema = z
  .looseObject({
    qurl_id: z.string(),
    label: z.string().optional(),
    // Same drift-tolerance rationale as qurlSchema.status — token-level
    // status is wider and just as exposed to a new server-side value
    // reaching a host between weekly snapshot runs.
    status: z
      .preprocess(
        (input) => observeStatus("token.status", input, tokenStatuses),
        z.enum(tokenStatuses).catch("unknown"),
      )
      .describe(
        "Per-token status (wider than resource status — tokens may be consumed/expired independently)",
      ),
    // QurlSummary in api-spec/qurls.yaml intentionally has no `required`
    // list, so these server-owned details are optional even though most
    // responses include them.
    one_time_use: z.boolean().optional(),
    max_sessions: z.number().optional(),
    session_duration: z
      .number()
      .optional()
      .describe("Seconds of access granted after a successful resolve"),
    use_count: z.number().optional(),
    qurl_site: z.string().optional(),
    access_policy: accessPolicy.optional(),
    created_at: z.string().optional(),
    expires_at: z.string().optional(),
  })
  .describe("Single access token belonging to a qURL resource");

/** Stable QURL resource shape returned by get/list/update/extend. */
export const qurlSchema = z.looseObject({
  crid: z.string().optional(),
  private: z.boolean().optional(),
  consumer_access: z
    .object({
      mode: z.string(),
      version: z.number().optional(),
      contract_id: z.string().optional(),
    })
    .optional(),
  resource_id: z.string().describe("Stable resource identifier (public key or legacy r_ ID)"),
  qurl_site: z.string().optional(),
  target_url: z
    .string()
    .optional()
    .describe("Underlying URL the qURL protects; omitted on connector-owned resources"),
  description: z.string().optional(),
  tags: z.array(z.string()).optional(),
  expires_at: z.string(),
  created_at: z.string(),
  // Resources are active/revoked; tolerate "expired" from older responses.
  // The snapshot's expiration prose is stale; its enum is authoritative.
  // Keep the fail-soft sentinel, but distinguish coercion from a wire "unknown".
  status: z.preprocess(
    (input) => observeStatus("resource.status", input, resourceStatuses),
    z.enum(resourceStatuses).catch("unknown"),
  ),
  custom_domain: z.string().nullable().optional(),
  slug: z
    .string()
    .optional()
    .describe("Immutable per-owner resource identity, when one was supplied at create time"),
  preserve_host: z
    .boolean()
    .optional()
    .describe(
      "When true, the original Host header is preserved when proxying via the custom domain. " +
        "Only meaningful when custom_domain is set; defaults to false on the API side.",
    ),
  qurl_count: z.number().optional().describe("Number of access tokens minted for this resource"),
  qurls: z.array(accessTokenOutputSchema).optional(),
});

/** Ephemeral create-time payload — note `qurl_link` is one-shot. */
export const createQurlOutputSchema = z.looseObject({
  crid: z.string().optional().describe("Preferred ID for resource tools."),
  qurl_id: z.string().describe("Display-friendly qURL ID (q_ prefix)"),
  resource_id: z.string().describe("Stable resource identifier (public key or legacy r_ ID)"),
  qurl_link: z
    .string()
    .describe(
      "One-shot display access link — shown ONCE on creation, never returned again. Share immediately.",
    ),
  branded_domain: z
    .string()
    .optional()
    .describe("Bare branded hostname for anchor text when the resource has a usable custom domain"),
  qurl_site: z.string().optional(),
  expires_at: z.string().optional(),
  label: z.string().optional(),
  type: z.string().optional().describe("Resource type echoed from the create request"),
  email_delivery: emailDeliveryResultSchema.optional(),
});

export const getQurlOutputSchema = qurlSchema;
export const updateQurlOutputSchema = qurlSchema;
export const extendQurlOutputSchema = qurlSchema.extend({
  extended_qurl_id: z.string().optional().describe("The link that was extended"),
  extended_link_expires_at: z
    .string()
    .optional()
    .describe("The extended link's new expiry; report this, not the resource's own expires_at"),
  extend_warning: z
    .string()
    .optional()
    .describe("Present when the resource's expiry cuts the extended link short; tell the user"),
});

/**
 * Paginated list response. When `meta.has_more` is true, pass
 * `meta.next_cursor` as the `cursor` argument on the next call.
 */
export const listQurlsOutputSchema = z.looseObject({
  data: z.array(qurlSchema),
  meta: z.looseObject({
    next_cursor: z
      .string()
      .optional()
      .describe("Pass to a subsequent list_qurls call to fetch the next page"),
    has_more: z.boolean().describe("True if more pages are available beyond this response"),
    page_size: z.number().optional(),
    request_id: z.string().optional(),
  }),
});

/** A signed browser handoff or a legacy IP grant. */
export const resolveQurlOutputSchema = z
  .looseObject({
    target_url: z
      .string()
      .describe("For signed links, open this secret URL in the recipient browser."),
    crid: z.string().optional(),
    redemption: z.literal("open_in_browser").optional(),
    expires_at: z.string().optional(),
    resource_id: z.string().optional(),
    access_grant: z
      .looseObject({
        expires_in: z
          .number()
          .describe(
            "Seconds the network grant permits access from `src_ip` before re-resolution is required",
          ),
        granted_at: z.string(),
        src_ip: z.string().describe("Caller IP that the access grant is bound to"),
      })
      .optional()
      .describe("Legacy time-bound, IP-bound network access grant"),
  })
  .refine((d) =>
    d.redemption
      ? !!d.crid && !!d.expires_at && !d.access_grant
      : !!d.resource_id && !!d.access_grant,
  );

/** Mint response: a fresh `qurl_link` for an existing resource. One-shot, like create_qurl. */
export const mintLinkOutputSchema = z.looseObject({
  qurl_id: z.string().describe("Display-friendly qURL ID (q_ prefix) for the minted token"),
  qurl_link: z
    .string()
    .describe("Newly minted access link with one-shot display semantics, like create_qurl"),
  branded_domain: z
    .string()
    .optional()
    .describe("Bare branded hostname for anchor text when the resource has a usable custom domain"),
  expires_at: z.string().optional(),
  type: z.string().optional().describe("Resource type echoed from the underlying resource"),
  email_delivery: emailDeliveryResultSchema.optional(),
});

/** Response from the resource share endpoint. */
export const shareByCRIDOutputSchema = z.looseObject({
  qurl: z.string().describe("Temporary qURL access link for the supplied CRID"),
  qurl_id: z.string().optional().describe("Display-friendly ID for the minted access token"),
  crid: z.string().optional().describe("CRID associated with the generated link, when available"),
  type: z.string().describe("qURL link type"),
  expires_at: z.string().optional().describe("Link expiration timestamp, when returned"),
  expires_in_seconds: z.number().describe("Link lifetime in seconds"),
  single_use: z.boolean().describe("Whether the link can be used only once"),
});

export const uploadFileQurlOutputSchema = z.looseObject({
  resource_id: z
    .string()
    .describe(
      "Stable resource identifier (public key or legacy r_ ID) returned by the connector. Use mint_uploaded_file_link to issue another file link without uploading again; do not pass it to mint_link.",
    ),
  qurl_id: z
    .string()
    .optional()
    .describe(
      "The minted link's ID as the connector reports it (usually a q_ display ID, but not guaranteed), when it reports one. The link is minted by the connector and may belong to a different resource than resource_id, so do not pair them in revoke_qurl_token, update_qurl_token, or extend_qurl.",
    ),
  qurl_link: z
    .string()
    .describe("One-shot display access link for the uploaded file — share immediately"),
  expires_at: z.string().optional().describe("Link expiry as confirmed by the connector"),
  requested_expires_at: z
    .string()
    .optional()
    .describe(
      "The expiry this server requested from expires_in; compare with expires_at, which is what the connector confirmed",
    ),
  expires_at_differs_from_request: z
    .boolean()
    .optional()
    .describe(
      "Present when the connector's confirmed expiry differs from the requested expires_in by more than 5 seconds (clamped or clock skew); tell the user the actual expires_at",
    ),
  expires_at_later_than_requested: z
    .boolean()
    .optional()
    .describe(
      "Present when the confirmed expiry is later than requested: the link lives longer than asked and cannot be revoked from this server, so tell the user when it actually expires",
    ),
  expires_at_already_past: z
    .boolean()
    .optional()
    .describe(
      "Present when the confirmed expiry is already past by this server's clock (the connector clamped it, or this host's clock runs ahead); the link may not work, so tell the user and check the time",
    ),
  expires_at_unconfirmed: z
    .boolean()
    .optional()
    .describe(
      "Present when the connector confirmed no expiry, whether or not expires_in was given; tell the user the link's lifetime is unknown",
    ),
  unexpected_extra_link_count: z
    .number()
    .optional()
    .describe(
      "Present only if the connector minted more links than the one requested; those links may be live and should be reported to the user",
    ),
  unexpected_extra_qurl_ids: z
    .array(z.string())
    .optional()
    .describe(
      "Up to 10 identifiers the connector reported for those extra links (not necessarily q_ display IDs); may be fewer than unexpected_extra_link_count",
    ),
  file_name: z.string().describe("Filename registered with the connector"),
  content_type: z.string().describe("MIME type used for the uploaded file"),
  size_bytes: z.number().describe("Uploaded file size in bytes"),
  email_delivery: emailDeliveryResultSchema.optional(),
});

export const updateQurlTokenOutputSchema = accessTokenOutputSchema;

export const revokeQurlTokenOutputSchema = z.looseObject({
  resource_id: z.string(),
  qurl_id: z.string(),
  revoked: z.literal(true),
  message: z.string(),
});

export const listQurlSessionsOutputSchema = z.looseObject({
  data: z.array(
    z.looseObject({
      session_id: z.string(),
      qurl_id: z.string().optional(),
      src_ip: z.string().optional(),
      user_agent: z.string().optional(),
      created_at: z.string().optional(),
      last_seen_at: z.string().optional(),
    }),
  ),
  meta: z
    .looseObject({
      request_id: z.string().optional(),
    })
    .optional(),
});

export const terminateQurlSessionsOutputSchema = z.looseObject({
  resource_id: z.string(),
  session_id: z.string().optional(),
  terminated: z.number(),
  message: z.string(),
});

// Discriminated on `success` so the schema enforces the API's
// mutual-exclusivity contract — a host or planner generating UI from
// the schema will only show success-fields under `success: true` and
// the `error` block under `success: false`, never both.
const batchItemSuccessSchema = z.looseObject({
  index: z.number().describe("Index of the corresponding item in the input `items` array"),
  success: z.literal(true),
  resource_id: z.string(),
  qurl_link: z.string().describe("One-shot display access link — shown ONCE on creation"),
  branded_domain: z
    .string()
    .optional()
    .describe("Bare branded hostname for anchor text when the resource has a usable custom domain"),
  qurl_site: z.string(),
  expires_at: z.string(),
});

const batchItemFailureSchema = z.looseObject({
  index: z.number().describe("Index of the corresponding item in the input `items` array"),
  success: z.literal(false),
  error: z.looseObject({
    code: z.string(),
    message: z.string(),
  }),
});

const batchItemResultSchema = z
  .discriminatedUnion("success", [batchItemSuccessSchema, batchItemFailureSchema])
  .describe("Per-item result. Discriminated on `success`.");

/**
 * Batch creation response. The handler sets `isError: true` when `failed > 0`
 * so agents can branch on partial failure without parsing JSON. `request_id`
 * is hoisted from response metadata for support correlation.
 *
 * Schema flattens the `{ data, meta }` envelope on `BatchCreateOutput` —
 * `output-schemas.types.test.ts` asserts the flattened shape against the
 * client interface so drift on either side fails compilation.
 */
export const batchCreateOutputSchema = z.looseObject({
  succeeded: z.number(),
  failed: z.number(),
  results: z.array(batchItemResultSchema),
  request_id: z.string().optional(),
});

/** Delete confirmation. The qURL is in a revoked state after this call. */
export const deleteQurlOutputSchema = z.looseObject({
  resource_id: z.string(),
  revoked: z.literal(true),
  was_already_revoked: z
    .boolean()
    .describe(
      "True when the API responded 404 (resource was already revoked or never existed). " +
        "Agents that need to distinguish 'I revoked it' from 'it was already gone' should branch on this.",
    ),
  message: z.string().describe("Human-readable confirmation message"),
});

export const mintedUploadedFileLinkOutputSchema = uploadFileQurlOutputSchema.omit({
  file_name: true,
  content_type: true,
  size_bytes: true,
  email_delivery: true,
});
