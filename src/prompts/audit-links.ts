import type { GetPromptResult } from "@modelcontextprotocol/sdk/types.js";

export function auditLinksPrompt() {
  return {
    name: "audit-links",
    description:
      "Review all active qURLs and identify expiring links, token counts, missing metadata, or potential issues.",
    handler: (): GetPromptResult => {
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "Audit my active qURL links. Follow these steps:",
                "",
                '1. Use list_qurls with status: "active". While meta.has_more is true, pass meta.next_cursor as cursor and keep the same filters to fetch every page.',
                "2. For each qURL, collect facts:",
                "   - Is it expiring within the next 24 hours? (flag as expiring-soon)",
                "   - How many access tokens does it have (qurl_count)?",
                "   - Is it missing tags for organization? (flag as untagged)",
                "   - Note any custom_domain it has configured — this is informational, not an issue.",
                "3. Summarize findings in a table with columns: crid, resource_id, target_url, status, tags, expires_at, qurl_count, custom_domain, and any flags.",
                "4. Recommend actions for any issues found (use extend_qurl or update_qurl_token to extend a link, update_qurl to add tags or update the description, revoke_qurl_token or delete_qurl to revoke).",
              ].join("\n"),
            },
          },
        ],
      };
    },
  };
}
