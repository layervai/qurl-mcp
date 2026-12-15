import { z } from "zod";
import type { IQURLClient } from "../client.js";
import {
  errorResult,
  allowsServerApiKeyFallback,
  publicName,
  withMissingApiKeyHandler,
  type ToolRuntimeOptions,
} from "./_shared.js";
import {
  emailDeliveryInputSchema,
  maybeDeliverToolEmail,
  singleLineEmailDetail,
  toEmailAugmentedResult,
} from "./email-delivery.js";
import { createQurlOutputSchema } from "./output-schemas.js";
import { findAccessRule, isPrivateMode, isToolResult, ruleIdSchema } from "./access-rules.js";

const RULE_LIMIT_FIELDS = ["expires_in", "one_time_use", "session_duration"] as const;

export const MAX_ACCESS_POLICY_IP_ITEMS = 100;
export const MAX_ACCESS_POLICY_GEO_ITEMS = 50;
export const MAX_AI_AGENT_CATEGORY_ITEMS = 20;
export const MAX_ACCESS_POLICY_IP_CHARACTERS = 64;
export const MAX_ACCESS_POLICY_GEO_CHARACTERS = 8;
export const MAX_AI_AGENT_CATEGORY_CHARACTERS = 128;
export const MAX_RESOURCE_TYPE_CHARACTERS = 64;

const boundedPolicyList = (item: z.ZodString, limit: number) => z.array(item).max(limit);

export const aiAgentPolicySchema = z.object({
  block_all: z.boolean().optional().describe("Block all recognized AI agents"),
  deny_categories: boundedPolicyList(
    z.string().min(1).max(MAX_AI_AGENT_CATEGORY_CHARACTERS),
    MAX_AI_AGENT_CATEGORY_ITEMS,
  )
    .optional()
    .describe(
      `AI agent categories to block (e.g., gptbot, commoncrawl; max ${MAX_AI_AGENT_CATEGORY_ITEMS} entries, ${MAX_AI_AGENT_CATEGORY_CHARACTERS} chars each)`,
    ),
  allow_categories: boundedPolicyList(
    z.string().min(1).max(MAX_AI_AGENT_CATEGORY_CHARACTERS),
    MAX_AI_AGENT_CATEGORY_ITEMS,
  )
    .optional()
    .describe(
      `AI agent categories to permit (all others blocked; max ${MAX_AI_AGENT_CATEGORY_ITEMS} entries, ${MAX_AI_AGENT_CATEGORY_CHARACTERS} chars each)`,
    ),
});

export const MAX_USER_AGENT_REGEX_CHARACTERS = 256;
const userAgentRegexSchema = z.string().max(MAX_USER_AGENT_REGEX_CHARACTERS);

export const accessPolicySchema = z.object({
  ip_allowlist: boundedPolicyList(
    z.string().min(1).max(MAX_ACCESS_POLICY_IP_CHARACTERS),
    MAX_ACCESS_POLICY_IP_ITEMS,
  )
    .optional()
    .describe("Allowed IP addresses or CIDR ranges (max 100 entries, 64 chars each)"),
  ip_denylist: boundedPolicyList(
    z.string().min(1).max(MAX_ACCESS_POLICY_IP_CHARACTERS),
    MAX_ACCESS_POLICY_IP_ITEMS,
  )
    .optional()
    .describe("Denied IP addresses or CIDR ranges (max 100 entries, 64 chars each)"),
  geo_allowlist: boundedPolicyList(
    z.string().min(1).max(MAX_ACCESS_POLICY_GEO_CHARACTERS),
    MAX_ACCESS_POLICY_GEO_ITEMS,
  )
    .optional()
    .describe("Allowed country codes (ISO 3166-1 alpha-2; max 50 entries, 8 chars each)"),
  geo_denylist: boundedPolicyList(
    z.string().min(1).max(MAX_ACCESS_POLICY_GEO_CHARACTERS),
    MAX_ACCESS_POLICY_GEO_ITEMS,
  )
    .optional()
    .describe("Denied country codes (ISO 3166-1 alpha-2; max 50 entries, 8 chars each)"),
  user_agent_allow_regex: userAgentRegexSchema
    .optional()
    .describe(`Regex to allow matching user agents (max ${MAX_USER_AGENT_REGEX_CHARACTERS} chars)`),
  user_agent_deny_regex: userAgentRegexSchema
    .optional()
    .describe(`Regex to deny matching user agents (max ${MAX_USER_AGENT_REGEX_CHARACTERS} chars)`),
  ai_agent_policy: aiAgentPolicySchema.optional().describe("Structured AI agent access control"),
});

export const createQurlSchema = z.object({
  type: z
    .string()
    .max(MAX_RESOURCE_TYPE_CHARACTERS)
    .optional()
    .describe(
      `Resource type for integrations allowed to mint non-url qURLs (max ${MAX_RESOURCE_TYPE_CHARACTERS} chars). Defaults to url.`,
    ),
  target_url: z.string().url().describe("The URL to protect with qURL"),
  name: publicName(100).describe(
    "Public name recipients see on the qURL page and in link previews; it also names the passkey they save. " +
      "Write a short, specific, human-readable title for what is shared (e.g. 'Q3 board deck', 'Acme staging dashboard'); never a generic or random string. " +
      "It is public on qurl.link: never include internal hostnames, IPs, secrets, or recipient details (max 100 chars, one line). Ignored when the target URL reuses an existing resource, which keeps its name. " +
      "Not the same as `label`, which identifies who one link is for.",
  ),
  label: z
    .string()
    .max(500)
    .optional()
    .describe("Human-readable label identifying who this qURL is for (max 500 chars)"),
  expires_in: z
    .string()
    .min(1)
    .optional()
    .describe('Duration string (e.g., "1h", "24h", "7d"; the API enforces 1m to 30d)'),
  one_time_use: z.boolean().optional().describe("Whether the link can only be used once"),
  max_sessions: z
    .number()
    .int()
    .min(0)
    .max(1000)
    .optional()
    .describe(
      "Maximum concurrent sessions for this qURL token (0 = unlimited when one_time_use is explicitly false; max 1000)",
    ),
  session_duration: z
    .string()
    .min(1)
    .optional()
    .describe(
      'How long access lasts after the recipient reaches the content (e.g., "1h"). ' +
        "This anchors the resource-level session-duration cap when a new resource is created.",
    ),
  custom_domain: z
    .string()
    .max(253)
    .optional()
    .describe(
      "Custom domain to assign to the auto-created resource (max 253 chars, must be registered/active/owned).",
    ),
  access_policy: accessPolicySchema.optional().describe("Access control policy for the qURL"),
  rule_id: ruleIdSchema
    .optional()
    .describe(
      "ID of a public access rule from list_access_rules. A rule with link limits sets expires_in and one_time_use, and session_duration when it has one; omit the fields it sets. Reading it needs qurl:read.",
    ),
  email_delivery: emailDeliveryInputSchema
    .optional()
    .describe(
      "Optional email notification settings for sending the generated qURL to one or more recipients.",
    ),
});

export function createQurlTool(client: IQURLClient, runtime: ToolRuntimeOptions) {
  return {
    name: "create_qurl",
    title: "Create qURL",
    description:
      "Create a qURL — a policy-bound, expiring access link that gates a target URL with optional IP/geo/UA/AI-agent filters and time or session limits. " +
      "**When to use:** minting a fresh protected access link for share-once or time-limited access (e.g. send a customer a 24-hour download link, gate a doc behind an IP allowlist, distribute a one-time-use credential to a contractor). " +
      "**Do NOT use this for chat-uploaded images, PDFs, screenshots, or file attachments.** In HTTP MCP mode, those should go through `upload_file_data_qurl`; in stdio mode, use `upload_file_qurl`. " +
      "**When NOT to use:** use `mint_link` when you already have a resource identifier and just need an additional access token under it — `create_qurl` identifies the resource by target URL and may return an existing same-type resource grouping. " +
      "Use `batch_create_qurls` to create many in one round-trip. " +
      "Use `update_qurl` to retag or extend an existing resource without minting a new one. " +
      "To share with a saved public access rule, pass its `rule_id` from `list_access_rules`; private rules use `publish_crid`. " +
      "If the user says 'give me the qURL of this image/file' and the content was uploaded in chat, this is the wrong tool. " +
      "**Behavior:** not idempotent — calling twice produces two distinct qURL tokens, though both may share the same `resource_id` when the target URL groups to an existing same-type resource (this tool doesn't surface the underlying API's `Idempotency-Key` header). " +
      "The returned `qurl_link` is shown ONCE in this response and is never recoverable through `get_qurl` or `list_qurls`; persist or share it immediately. " +
      "A returned resource is in `active` status with the policy and per-token limits applied. " +
      "Set `expires_in` explicitly for a predictable lifetime; otherwise the service uses its defaults. Read `expires_at` in the response. " +
      "`max_sessions` is per minted qURL, not resource-wide; set `one_time_use: false` explicitly when you need `max_sessions: 0` to mean unlimited visitors. " +
      "**Returns:** `{ crid: string (preferred for management), qurl_id: string (q_…), resource_id: string, qurl_link: string (shown once), branded_domain?: string, qurl_site: string, expires_at: string (RFC 3339), label?: string, type?: string }`. " +
      "`qurl_id` is the only `q_…` display ID an agent gets in this response — keep it if you plan a follow-up against `get_qurl`/`update_qurl`/`mint_link` (which accept either prefix). " +
      "Example: `create_qurl({ target_url: 'https://example.com/private', name: 'Private pricing page', expires_in: '24h', one_time_use: true, access_policy: { geo_allowlist: ['US'] } })`.",
    inputSchema: createQurlSchema,
    outputSchema: createQurlOutputSchema,
    annotations: {
      title: "Create qURL",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: withMissingApiKeyHandler(async (input: z.infer<typeof createQurlSchema>) => {
      const { email_delivery, rule_id, ...createInput } = input;
      if (rule_id !== undefined) {
        const rule = await findAccessRule(client, rule_id);
        if (isToolResult(rule)) return rule;
        if (rule.mode !== "public") {
          return errorResult(
            isPrivateMode(rule.mode)
              ? `Access rule ${rule.id} is private (${rule.mode}). Use publish_crid with this rule_id.`
              : `Access rule ${rule.id} uses mode ${rule.mode}, which this server cannot use.`,
          );
        }
        if (rule.payment) {
          return errorResult(`Access rule ${rule.id} takes payment, which this server cannot use.`);
        }
        // A public rule is a reusable link unless its limits say otherwise.
        createInput.one_time_use ??= false;
        if (rule.link_limits) {
          // The limits always set expires_in and one_time_use (omitted means false).
          const { expires_in, one_time_use = false, session_duration } = rule.link_limits;
          const set = {
            expires_in,
            one_time_use,
            ...(session_duration ? { session_duration } : {}),
          };
          const conflicts = RULE_LIMIT_FIELDS.filter(
            (field) => field in set && input[field] !== undefined,
          );
          if (conflicts.length > 0) {
            return errorResult(`Access rule ${rule.id} sets ${conflicts.join(", ")}; omit them.`);
          }
          Object.assign(createInput, set);
        }
      }
      const result = await client.createQURL(createInput);
      const emailResult = await maybeDeliverToolEmail({
        allowServerApiKeyFallback: allowsServerApiKeyFallback(runtime),
        delivery: email_delivery,
        defaultSubject: "Your secure qURL link is ready",
        detailLines: [
          "A secure qURL link has been created for you.",
          `Secure Link: ${singleLineEmailDetail(result.data.qurl_link)}`,
          // The SDK type requires expires_at; keep the guard so upstream
          // response drift cannot render "undefined" into a customer email.
          ...(result.data.expires_at
            ? [`Expires At: ${singleLineEmailDetail(result.data.expires_at)}`]
            : []),
          ...(result.data.qurl_site
            ? [`qURL Site: ${singleLineEmailDetail(result.data.qurl_site)}`]
            : []),
          ...(result.data.label ? [`Label: ${singleLineEmailDetail(result.data.label)}`] : []),
          ...(result.data.type ? [`Type: ${singleLineEmailDetail(result.data.type)}`] : []),
        ],
      });
      return toEmailAugmentedResult(result.data, emailResult);
    }),
  };
}
