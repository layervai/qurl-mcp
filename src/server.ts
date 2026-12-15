import { feedbackEnabled } from "./services/feedback.js";
import { submitFeedbackTool } from "./tools/submit-feedback.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { IQURLClient } from "./client.js";
import { cliCallContext, type CancelSignal, type IQurlCli } from "./qurl-cli.js";
import { localCliToolFactories } from "./tools/local-cli.js";
import {
  publishCridTool,
  manageCridAccessTool,
  listCridAccessTool,
  manageCridAccessWriteTool,
} from "./tools/consumer-access.js";
import { createQurlTool } from "./tools/create-qurl.js";
import { listAccessRulesTool } from "./tools/access-rules.js";
import { resolveQurlTool } from "./tools/resolve-qurl.js";
import { listQurlsTool } from "./tools/list-qurls.js";
import { getQurlTool } from "./tools/get-qurl.js";
import { deleteQurlTool } from "./tools/delete-qurl.js";
import { extendQurlTool } from "./tools/extend-qurl.js";
import { updateQurlTool } from "./tools/update-qurl.js";
import { mintLinkTool } from "./tools/mint-link.js";
import { shareByCRIDTool } from "./tools/share-by-crid.js";
import { batchCreateTool } from "./tools/batch-create.js";
import { revokeQurlTokenTool } from "./tools/revoke-qurl-token.js";
import { updateQurlTokenTool } from "./tools/update-qurl-token.js";
import { listQurlSessionsTool } from "./tools/list-qurl-sessions.js";
import { terminateQurlSessionsTool } from "./tools/terminate-qurl-sessions.js";
import { uploadFileDataQurlTool } from "./tools/upload-file-data-qurl.js";
import { uploadFileQurlTool } from "./tools/upload-file-qurl.js";
import { uploadTextQurlTool } from "./tools/upload-text-qurl.js";
import { mintUploadedFileLinkTool } from "./tools/mint-uploaded-file-link.js";
import {
  zodErrorToToolResult,
  type ToolResult,
  type ToolAnnotations,
  type ToolRuntimeOptions,
} from "./tools/_shared.js";
import { linksResource } from "./resources/links.js";
import { usageResource } from "./resources/usage.js";
import { secureAServicePrompt } from "./prompts/secure-a-service.js";
import { auditLinksPrompt } from "./prompts/audit-links.js";
import { rotateAccessPrompt } from "./prompts/rotate-access.js";
import { toolScopes } from "./auth/hosted-oauth.js";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";

// Expose CRID first, preserving older callers and each tool's original
// validation. File connector IDs are a separate namespace.
function resourceInputs(
  schema: z.ZodObject,
  name: string,
  handler: (input: unknown) => Promise<ToolResult>,
) {
  const shape = schema.shape;
  if (!("resource_id" in shape) || "crid" in shape || name === "mint_uploaded_file_link")
    return { schema, handler };
  const { resource_id, ...other } = shape;
  return {
    schema: z.strictObject({
      crid: z
        .string()
        .regex(/^(?:[a-z2-7]{47}|[a-z2-7]{60})$/)
        .optional()
        .describe("Preferred resource ID. Supply crid or resource_id, never both."),
      resource_id: resource_id.optional().describe("Compatibility argument. Prefer crid."),
      ...other,
    }),
    handler: async (input: unknown) => {
      if (typeof input !== "object" || !input || !("crid" in input) || input.crid === undefined)
        return handler(input);
      if ("resource_id" in input && input.resource_id !== undefined)
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Supply crid or resource_id, never both." }],
        };
      const { crid, ...args } = input;
      return handler({ ...args, resource_id: crid });
    },
  };
}

type ToolDefinition<S extends z.ZodObject> = {
  name: string;
  title: string;
  description: string;
  inputSchema: S;
  outputSchema: z.ZodObject;
  annotations: ToolAnnotations;
  handler: (input: z.output<NoInfer<S>>) => Promise<ToolResult>;
};

type RawToolFactory = (client: IQURLClient, runtime: ToolRuntimeOptions) => unknown;
export type ToolFactory = ((
  client: IQURLClient,
  runtime: ToolRuntimeOptions,
) => Omit<ToolDefinition<z.ZodObject>, "handler"> & {
  handler: (input: unknown) => Promise<ToolResult>;
}) & { source: RawToolFactory };

/**
 * Keep schema/handler types together before erasing heterogeneous inputs.
 * The SDK parses before dispatch: input schemas must accept their parsed output.
 * Registered handlers take one input; transport context stays outside this seam.
 */
export function defineToolFactory<S extends z.ZodObject>(
  factory: (client: IQURLClient, runtime: ToolRuntimeOptions) => ToolDefinition<S>,
): ToolFactory {
  return Object.assign(
    (client: IQURLClient, runtime: ToolRuntimeOptions) => {
      const tool = factory(client, runtime);
      return {
        ...tool,
        handler: async (input: unknown) => {
          const parsed = await tool.inputSchema.safeParseAsync(input);
          if (!parsed.success) return zodErrorToToolResult(parsed.error);
          return tool.handler(parsed.data);
        },
      };
    },
    { source: factory },
  );
}

export type ServerMode = ToolRuntimeOptions["mode"];

const sharedToolFactories = [
  defineToolFactory(submitFeedbackTool),
  defineToolFactory(publishCridTool),
  defineToolFactory(manageCridAccessTool),
  defineToolFactory(createQurlTool),
  defineToolFactory(listAccessRulesTool),
  defineToolFactory(resolveQurlTool),
  defineToolFactory(listQurlsTool),
  defineToolFactory(getQurlTool),
  defineToolFactory(deleteQurlTool),
  defineToolFactory(extendQurlTool),
  defineToolFactory(updateQurlTool),
  defineToolFactory(mintLinkTool),
  defineToolFactory(shareByCRIDTool),
  defineToolFactory(batchCreateTool),
  defineToolFactory(revokeQurlTokenTool),
  defineToolFactory(updateQurlTokenTool),
  defineToolFactory(listQurlSessionsTool),
  defineToolFactory(terminateQurlSessionsTool),
] satisfies ToolFactory[];

const connectorToolFactories: ToolFactory[] = [
  defineToolFactory(uploadFileQurlTool),
  defineToolFactory(uploadFileDataQurlTool),
  defineToolFactory(uploadTextQurlTool),
  defineToolFactory(mintUploadedFileLinkTool),
];

export const toolFactories = [
  ...sharedToolFactories,
  ...connectorToolFactories,
] satisfies ToolFactory[];

export function getToolFactoriesForMode(mode: ServerMode): ToolFactory[] {
  // Security boundary: remote HTTP callers can upload bounded request bytes
  // but never choose server-local paths. upload_text_qurl may read only the
  // tool's own mkdtemp PDF in HTTP mode. Local stdio callers may use all three
  // upload forms, including caller-chosen paths and base64/text attachments.
  return mode === "http"
    ? toolFactories.filter((factory) => factory.source !== uploadFileQurlTool)
    : toolFactories;
}

/** Told to the client, so the agent can tell the user which identity it uses. */
export const LOCAL_CLI_INSTRUCTIONS =
  "This qURL server runs without a LayerV account: QURL_API_KEY is not set, so resource tools run the qURL CLI " +
  "(qurl) installed on this machine, and resources belong to this machine's qURL identity. Use publish_crid " +
  "to share a new app even when list_crids is empty; no API key is needed. Mention the missing QURL_API_KEY " +
  "if the user expects their LayerV account or refers to account resources that are not listed. Resources are private. " +
  "For a new app shared with named email recipients, use invite_only and send invitations only to those recipients " +
  "with manage_crid_access. In your final reply, list each invited email address exactly and the full resource_url; " +
  "do not replace the addresses with names or phrases such as both listed addresses. Confirm nobody else only after reading all invitation pages. " +
  "For an existing resource, read its current policy with list_crids first and do not change it without " +
  "the user authorizing that policy change. " +
  "For other consumer_access policies, use manage_crid_access and the policy's approval fields. Only legacy resources " +
  "without consumer_access use manage_crid_requests and the six-digit code the person requesting access gives the user. " +
  "A six-digit code alone never authorizes approval on a resource with consumer_access. Ask which listed request the user wants to approve (the verified email for review); keys needs the intended public credential and contract needs a trusted entitlement receipt. Wait for that instruction. Never ask consumers to forward email verification codes to the publisher.";

/**
 * Server for stdio without QURL_API_KEY: resource tools run the locally
 * installed qURL CLI, which publishes without an account. Feedback goes to LayerV. Only resource tools that
 * work this way are registered. The account-key tools, the link resources,
 * and the prompts that drive them are not listed at all, so an agent never
 * plans around a tool that can only fail here.
 */
export function createLocalCliServer(cli: IQurlCli, version: string): McpServer {
  const server = new McpServer({ name: "qurl", version }, { instructions: LOCAL_CLI_INSTRUCTIONS });
  if (feedbackEnabled()) {
    const feedback = submitFeedbackTool();
    server.registerTool(
      feedback.name,
      {
        title: feedback.title,
        description: feedback.description,
        inputSchema: feedback.inputSchema,
        outputSchema: feedback.outputSchema,
        annotations: feedback.annotations,
      },
      feedback.handler,
    );
  }
  for (const factory of localCliToolFactories) {
    const tool = factory(cli);
    const registered = resourceInputs(tool.inputSchema, tool.name, tool.handler);
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // The whole object, not its shape: the SDK rebuilds a shape as a
        // loose object and drops unknown keys, so a call with an argument
        // these tools do not have (say public: true) would run without it
        // instead of being refused.
        inputSchema: registered.schema,
        outputSchema: tool.outputSchema,
        annotations: tool.annotations,
      },
      // The request's abort signal reaches every qurl run of this call.
      (input: unknown, extra: { signal?: CancelSignal }) =>
        cliCallContext.run({ signal: extra.signal }, () => registered.handler(input)),
    );
  }
  return server;
}

export function createServer(
  client: IQURLClient,
  version: string,
  mode: ServerMode = "stdio",
  maxUploadFileDataBytes?: number,
  capabilities: {
    uploads: boolean;
    email: boolean;
    oauth?: { scopes: string[]; resourceMetadataUrl: string };
  } = {
    uploads: false,
    email: false,
  },
): McpServer {
  const server = new McpServer({
    name: "qurl",
    version,
  });

  const factories = getToolFactoriesForMode(mode);
  const catalog: ToolFactory[] = capabilities.oauth
    ? [
        ...factories.map((factory) =>
          factory.source === manageCridAccessTool
            ? defineToolFactory(manageCridAccessWriteTool)
            : factory,
        ),
        defineToolFactory(listCridAccessTool),
      ]
    : factories;
  for (const factory of catalog) {
    const tool = factory(client, { mode, maxUploadFileDataBytes });
    if (tool.name === "submit_feedback" && !feedbackEnabled(mode)) continue;
    if (!capabilities.uploads && connectorToolFactories.includes(factory)) continue;
    const inputSchema =
      !capabilities.email && "email_delivery" in tool.inputSchema.shape
        ? tool.inputSchema.omit({ email_delivery: true })
        : tool.inputSchema;
    const registered = resourceInputs(inputSchema, tool.name, tool.handler);
    const oauth = capabilities.oauth;
    // Preserve the output object catchall in the advertised JSON Schema.
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.name === "submit_feedback" ? inputSchema : registered.schema.shape,
        outputSchema: tool.outputSchema,
        // Anthropic directory review requires this hint for all data changes, including additions.
        annotations:
          oauth && !tool.annotations.readOnlyHint
            ? { ...tool.annotations, destructiveHint: true }
            : tool.annotations,
        ...(oauth
          ? {
              _meta: {
                securitySchemes: [{ type: "oauth2", scopes: toolScopes(tool.name) }],
              },
            }
          : {}),
      },
      async (input: unknown) => {
        const required = oauth ? toolScopes(tool.name, input) : [];
        if (oauth && !required.every((scope) => oauth.scopes.includes(scope))) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: "Reconnect your account with the required permission.",
              },
            ],
            _meta: {
              "mcp/www_authenticate": [
                `Bearer resource_metadata="${oauth.resourceMetadataUrl}", error="insufficient_scope", error_description="Additional permission required.", scope="${required.join(" ")}"`,
              ],
            },
          };
        }
        return registered.handler(input);
      },
    );
  }

  // Register resources
  for (const factory of [linksResource, usageResource]) {
    const resource = factory(client);
    server.resource(resource.name, resource.uri, async () => {
      if (capabilities.oauth && !capabilities.oauth.scopes.includes("qurl:read")) {
        throw new McpError(ErrorCode.InvalidRequest, "Resource access requires qurl:read.");
      }
      return resource.handler();
    });
  }

  // Register prompts
  const secure = secureAServicePrompt();
  server.prompt(secure.name, secure.description, secure.args, secure.handler);

  const audit = auditLinksPrompt();
  server.prompt(audit.name, audit.description, audit.handler);

  const rotate = rotateAccessPrompt();
  server.prompt(rotate.name, rotate.description, rotate.args, rotate.handler);

  return server;
}
