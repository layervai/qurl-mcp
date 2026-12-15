import { z } from "zod";
import type { IQURLClient } from "../client.js";
import {
  toStructuredContent,
  withMissingApiKeyHandler,
  type ToolRuntimeOptions,
} from "./_shared.js";
import { resolveQurlOutputSchema } from "./output-schemas.js";

export const resolveQurlSchema = z.object({
  crid: z
    .string()
    .regex(/^(?:[a-z2-7]{47}|[a-z2-7]{60})$/)
    .optional()
    .describe("Expected CRID from an independent source for a signed link."),
  access_token: z
    .string()
    .min(1)
    .describe("Full signed qURL, qv2t1 fragment, or legacy at_ token. Treat as a secret."),
});

export function resolveQurlTool(
  client: IQURLClient,
  _runtime: ToolRuntimeOptions = { mode: "stdio" },
) {
  return {
    name: "resolve_qurl",
    title: "Resolve qURL Access Token",
    description:
      "Resolve a signed qURL to its verified CRID and a private browser link. For open_in_browser, open target_url unchanged in the recipient browser. Keep the fragment secret. Only opening the link checks revocation and consumes a use. " +
      "A legacy at_ token instead requests an IP-bound network access grant immediately and may consume a use. Never retry automatically. Use get_qurl with crid for management details.",
    inputSchema: resolveQurlSchema,
    outputSchema: resolveQurlOutputSchema,
    annotations: {
      title: "Resolve qURL Access Token",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: withMissingApiKeyHandler(async (input: z.infer<typeof resolveQurlSchema>) => {
      const result = await client.resolveQURL(input);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result.data),
          },
        ],
        structuredContent: toStructuredContent(result.data),
      };
    }),
  };
}
