import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { describe, it, expect, vi } from "vitest";
import type { IQURLClient } from "../client.js";
import { toolFactories } from "../server.js";
import {
  makeMockClient,
  mockConnectorFetch,
  readApiSpec,
  sampleAccessToken,
  sampleBatchCreateOutput,
  sampleCreateQURLData,
  sampleMintLinkOutput,
  sampleShareCRIDOutput,
  sampleQURL,
  sampleResolveOutput,
  sampleSession,
} from "./helpers.js";

const tools = toolFactories.map((factory) => factory(makeMockClient(), { mode: "stdio" }));
const factoryByName = new Map(
  toolFactories.map(
    (factory) => [factory(makeMockClient(), { mode: "stdio" }).name, factory] as const,
  ),
);

describe("TDQS tool metadata coverage", () => {
  for (const tool of tools) {
    describe(tool.name, () => {
      it("declares a non-empty title", () => {
        expect(tool.title).toBeTruthy();
        expect(typeof tool.title).toBe("string");
      });

      it("has a substantive description (>= 80 chars)", () => {
        expect(tool.description.length).toBeGreaterThanOrEqual(80);
      });

      it("declares an inputSchema as a ZodObject", () => {
        expect(tool.inputSchema).toBeDefined();
        // Duck-type via `.shape` so this stays robust to Zod major-version drift.
        expect(typeof tool.inputSchema.shape).toBe("object");
      });

      it("declares an outputSchema as a ZodObject", () => {
        expect(tool.outputSchema).toBeDefined();
        expect(typeof tool.outputSchema.shape).toBe("object");
        expect(Object.keys(tool.outputSchema.shape).length).toBeGreaterThan(0);
      });

      it("declares all four canonical annotations as booleans", () => {
        expect(typeof tool.annotations.readOnlyHint).toBe("boolean");
        expect(typeof tool.annotations.destructiveHint).toBe("boolean");
        expect(typeof tool.annotations.idempotentHint).toBe("boolean");
        expect(typeof tool.annotations.openWorldHint).toBe("boolean");
      });

      it("sets openWorldHint=true (every tool talks to the qURL API)", () => {
        expect(tool.annotations.openWorldHint).toBe(true);
      });

      it("keeps top-level title and annotations.title in sync", () => {
        // Both fields are spec-distinct (different consumers), but every
        // tool in this repo uses the same string for both. Lock that
        // convention so a future divergence is intentional, not drift.
        expect(tool.annotations.title).toBe(tool.title);
      });
    });
  }

  describe("disambiguation guidance in descriptions", () => {
    // The 80-char floor catches missing rich text but not 200-char fluff.
    // For tools that overlap with siblings, lock in the "Use `xxx` instead"
    // guidance so an inattentive description rewrite can't drop it.
    const expected: Record<string, string[]> = {
      delete_qurl: ["update_qurl"],
      update_qurl: ["extend_qurl", "delete_qurl"],
      extend_qurl: ["update_qurl"],
      mint_link: ["create_qurl", "update_qurl"],
      mint_uploaded_file_link: ["mint_link", "upload_file_data_qurl"],
      batch_create_qurls: ["create_qurl"],
      list_qurls: ["get_qurl", "resolve_qurl"],
      create_qurl: ["mint_link", "batch_create_qurls", "update_qurl"],
      revoke_qurl_token: ["delete_qurl"],
      update_qurl_token: ["update_qurl", "revoke_qurl_token"],
      list_qurl_sessions: ["terminate_qurl_sessions", "get_qurl"],
      list_access_rules: ["create_qurl", "publish_crid"],
      terminate_qurl_sessions: ["list_qurl_sessions"],
      upload_file_data_qurl: ["upload_file_qurl", "create_qurl", "mint_link"],
      upload_file_qurl: ["create_qurl", "mint_link"],
      upload_text_qurl: ["upload_file_data_qurl", "upload_file_qurl", "create_qurl"],
    };
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const [name, siblings] of Object.entries(expected)) {
      it(`${name} description references ${siblings.join(", ")}`, () => {
        const description = byName.get(name)?.description ?? "";
        for (const sibling of siblings) {
          expect(description).toContain(sibling);
        }
      });
    }
  });

  describe("Returns block keys exist in outputSchema", () => {
    // The TDQS template includes a `**Returns:** \`{ ... }\`` block listing
    // the response shape. An out-of-date Returns block tells an LLM agent
    // to plan against fields that don't exist (or omits real ones), which
    // is exactly the disambiguation rot the rewrite is trying to prevent.
    // Lock it down by parsing the *top-level* keys from the block and
    // asserting each appears in the tool's outputSchema.shape. Nested
    // shapes (e.g. `meta: { has_more, … }`) are out of scope for this
    // structural check — and not caught by the round-trip test below
    // either, which validates the handler's structuredContent against
    // outputSchema (handler ↔ schema), not the description's nested
    // claims against the schema. A future test could close that gap;
    // top-level coverage is the bigger lever for now.
    //
    // **One-directional by design.** This enforces description ⊆ schema:
    // a key claimed in the description must exist in the schema. It does
    // *not* enforce the inverse (every schema key must be documented).
    // Adding a schema field without updating the description will pass
    // this test silently — that's intentional, since not every field is
    // worth surfacing in the description, but flagging so a future
    // reader doesn't assume bidirectional coverage.
    //
    // **Bare keys only.** The walker matches identifier-followed-by-colon
    // at depth 0. A future Returns block that wraps keys in backticks or
    // quotes (e.g. `` `success`: literal `true` ``) will skip them
    // silently — adapt the walker if/when that pattern shows up.
    //
    // Tools without a Returns block (or whose block describes a
    // discriminated/wrapped shape) are skipped here.
    const topLevelKeys = (body: string): string[] => {
      const keys: string[] = [];
      // Sticky regex: anchored to lastIndex, so we walk `body` without
      // re-slicing on every iteration.
      const keyRe = /([a-zA-Z_]\w*)\??\s*:/y;
      let depth = 0;
      // Skip everything inside a quoted/backticked literal so a prose
      // colon (e.g. `string ("RFC 3339: timestamps")`) doesn't capture
      // the preceding word as a fake key. Tracks the active opener; null
      // means we're not in a string. Backticks are treated as flat
      // strings — Returns blocks today don't carry template-literal
      // `${…}` interpolations, and any future block that does will need
      // an interpolation-aware extension to this walker.
      let inString: '"' | "'" | "`" | null = null;
      let i = 0;
      while (i < body.length) {
        const ch = body[i];
        if (inString !== null) {
          if (ch === "\\") {
            // Skip the escaped char so an escaped quote doesn't end the
            // literal. Guard against a trailing backslash so `i += 2`
            // doesn't overshoot — exit cleanly instead.
            if (i + 1 >= body.length) break;
            i += 2;
            continue;
          }
          if (ch === inString) inString = null;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          inString = ch;
          i++;
          continue;
        }
        if (ch === "{") {
          depth++;
          i++;
          continue;
        }
        if (ch === "}") {
          // Clamp at zero. Returns blocks should be balanced, but a
          // malformed input shouldn't make `depth` go negative and
          // accidentally re-enter the depth-0 capture branch.
          depth = Math.max(0, depth - 1);
          i++;
          continue;
        }
        if (depth === 0) {
          keyRe.lastIndex = i;
          const m = keyRe.exec(body);
          if (m) {
            keys.push(m[1]);
            i = keyRe.lastIndex;
            continue;
          }
        }
        i++;
      }
      return keys;
    };
    // Find `**Returns:** \`{ ... }\`` and return the body between the
    // outermost balanced braces. A non-greedy regex would truncate at
    // the first `}` (e.g. inside `meta: { … }`) and silently miss any
    // top-level keys that follow the nested object — this walker
    // returns the full balanced body so topLevelKeys sees them all.
    const extractReturnsBody = (description: string): string | null => {
      const marker = description.match(/\*\*Returns:\*\*\s*`\{/);
      if (!marker || marker.index === undefined) return null;
      const open = marker.index + marker[0].length - 1;
      let depth = 0;
      for (let i = open; i < description.length; i++) {
        if (description[i] === "{") depth++;
        else if (description[i] === "}") {
          depth--;
          if (depth === 0) return description.slice(open + 1, i);
        }
      }
      return null;
    };
    for (const tool of tools) {
      const body = extractReturnsBody(tool.description);
      if (body === null) continue;
      it(`${tool.name} Returns block claims only keys present in schema`, () => {
        const claimed = topLevelKeys(body);
        expect(claimed.length, `${tool.name} Returns block parsed zero keys`).toBeGreaterThan(0);
        const schemaKeys = new Set(Object.keys(tool.outputSchema.shape));
        for (const key of claimed) {
          expect(
            schemaKeys,
            `Returns block claims '${key}' but it isn't in ${tool.name}'s outputSchema`,
          ).toContain(key);
        }
      });
    }
  });

  describe("schema describe() and tool description stay aligned", () => {
    it("pins status omission, filter combination, and sort to the source spec", async () => {
      const { listQurlsSchema } = await import("../tools/list-qurls.js");
      const description = tools.find((tool) => tool.name === "list_qurls")!.description;
      const spec = readApiSpec();
      const operation = spec.split("      operationId: listQurls\n");
      const parameters = operation[1]?.split("      responses:")[0]?.replace(/\s+/g, " ") ?? "";
      const contract =
        "Omitting status applies no status filter: active and revoked resources may both be returned";
      expect(parameters).toContain(contract);
      expect(listQurlsSchema.shape.status.description).toContain(contract);
      expect(description).toContain(contract);
      expect(description).not.toContain("By default only `active`");
      const listDescription = operation[0]?.split("    get:").at(-1)?.replace(/\s+/g, " ");
      expect(listDescription).toContain("Multiple filter parameters combine with AND");
      expect(description).toContain("Filters AND together");
      expect(parameters).toContain("Defaults to created_at:desc");
      expect(description).toContain("Sort defaults to `created_at:desc`");
      expect(parameters).toContain("A field without a direction uses asc");
      expect(listQurlsSchema.shape.sort.description).toContain(
        "A field without a direction uses asc",
      );
      expect(description).toContain("A field without a direction uses asc");
      const deletion = tools.find((tool) => tool.name === "delete_qurl")!.description;
      expect(deletion).toContain('use `status: "revoked"`');
      expect(deletion).not.toContain("By default the resource is excluded");
    });
  });

  describe("description claims pinned against api-spec defaults", () => {
    // Strong factual claims about API defaults (e.g. "expires_in defaults
    // to 24h") become silent lies if the server-side default moves. Read
    // the snapshot at api-spec/qurls.yaml — the same file the spec-drift
    // workflow already monitors — and assert the description quotes the
    // value verbatim. If the spec changes, the drift workflow updates the
    // file and this test forces a description update at the same time.
    const spec = readApiSpec();

    it("create_qurl does not promise a fixed API expiration default", () => {
      const createSchema = spec.split("    CreateQurlRequest:\n")[1]?.split(/\n {4}\S/)[0];
      expect(createSchema).toContain("Set this field explicitly for a predictable lifetime");
      const description = tools.find((tool) => tool.name === "create_qurl")!.description;
      expect(description).toContain("Set `expires_in` explicitly");
      expect(description).toContain("Read `expires_at` in the response");
      expect(description).not.toMatch(/defaults? to \*\*\d+[smhdw]\*\*/i);
    });
  });

  describe("safety hints match tool semantics", () => {
    const byName = new Map(tools.map((t) => [t.name, t]));

    it("marks read-only tools as readOnlyHint", () => {
      const readOnlyNames = new Set([
        "list_qurls",
        "get_qurl",
        "list_qurl_sessions",
        "list_access_rules",
      ]);
      for (const tool of tools) {
        if (readOnlyNames.has(tool.name)) {
          expect(tool.annotations.readOnlyHint).toBe(true);
          expect(tool.annotations.destructiveHint).toBe(false);
        } else {
          expect(tool.annotations.readOnlyHint).toBe(false);
        }
      }
    });

    it("marks destructive tools as destructiveHint", () => {
      expect(byName.get("delete_qurl")?.annotations.destructiveHint).toBe(true);
      expect(byName.get("revoke_qurl_token")?.annotations.destructiveHint).toBe(true);
      expect(byName.get("terminate_qurl_sessions")?.annotations.destructiveHint).toBe(true);
    });
  });
});

/**
 * Round-trip contract for every tool: `structuredContent` validates
 * against the declared `outputSchema`, and (where text is JSON) the two
 * views agree. Without this, schema/handler drift would only fail at
 * host call time. delete_qurl is an intentional exception — its text is
 * a human-readable confirmation, not the JSON payload.
 */
describe("structuredContent ↔ outputSchema round-trip", () => {
  type Case = {
    // Generic over all tool schemas, so input is loosely typed; per-tool tests
    // exercise the strict input schema.
    input: Record<string, unknown>;
    clientOverrides: Partial<IQURLClient>;
    textIsJson?: boolean;
    setup?: () => void | (() => void);
  };

  const qurlFixture = sampleQURL();
  const uploadFixturePath = resolvePath("src/__tests__/fixtures/sample.pdf");
  const uploadFixtureBase64 = readFileSync(uploadFixturePath).toString("base64");
  const setupConnectorFixture = () => {
    const originalApiKey = process.env.QURL_API_KEY;
    const originalConnectorUrl = process.env.QURL_CONNECTOR_URL;
    const originalFetch = globalThis.fetch;
    process.env.QURL_API_KEY = "lv_live_test";
    process.env.QURL_CONNECTOR_URL = "https://connector.test";
    globalThis.fetch = mockConnectorFetch();
    return () => {
      process.env.QURL_API_KEY = originalApiKey;
      process.env.QURL_CONNECTOR_URL = originalConnectorUrl;
      globalThis.fetch = originalFetch;
    };
  };
  const cases: Record<string, Case> = {
    submit_feedback: {
      input: { category: "friction", message: "The error needs an action to take." },
      clientOverrides: {},
      setup: () => {
        const previousFetch = globalThis.fetch;
        globalThis.fetch = vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              feedback_id: "c572d71e-fb5b-4f38-a632-5f697252856d",
              status: "sent_for_human_review",
            }),
          ),
        );
        return () => {
          globalThis.fetch = previousFetch;
        };
      },
    },
    publish_crid: {
      input: {
        target_url: "https://example.com",
        app_name: "Team dashboard",
        policy: { mode: "invite_only", version: 1 },
      },
      clientOverrides: {
        protectUrl: vi.fn().mockResolvedValue({
          details: {
            resource_id: "r_test1234567",
            crid: "a".repeat(60),
            private: true,
            consumer_access: { mode: "invite_only", version: 1 },
          },
        }),
      },
    },
    manage_crid_access: {
      input: { action: "list_grants", resource_id: "r_test1234567" },
      clientOverrides: {
        listConsumerGrants: vi.fn().mockResolvedValue({ grants: [], next_cursor: "" }),
      },
    },
    create_qurl: {
      input: { target_url: "https://example.com", name: "Test share" },
      clientOverrides: {
        createQURL: vi.fn().mockResolvedValue({ data: sampleCreateQURLData() }),
      },
    },
    resolve_qurl: {
      input: { access_token: "at_abc123def456" },
      clientOverrides: {
        resolveQURL: vi.fn().mockResolvedValue({ data: sampleResolveOutput() }),
      },
    },
    list_qurls: {
      input: {},
      clientOverrides: {
        listQURLs: vi.fn().mockResolvedValue({ data: [qurlFixture], meta: { has_more: false } }),
      },
    },
    get_qurl: {
      input: { resource_id: "r_test1234567" },
      clientOverrides: { getQURL: vi.fn().mockResolvedValue({ data: qurlFixture }) },
    },
    delete_qurl: {
      input: { resource_id: "r_test1234567" },
      clientOverrides: { deleteQURL: vi.fn().mockResolvedValue(undefined) },
      textIsJson: false,
    },
    extend_qurl: {
      input: { resource_id: "r_test1234567", extend_by: "24h" },
      clientOverrides: {
        getQURL: vi.fn().mockResolvedValue({
          data: { ...qurlFixture, qurls: [sampleAccessToken({ status: "active" })] },
        }),
        updateQurlToken: vi.fn().mockResolvedValue({ data: sampleAccessToken() }),
      },
    },
    update_qurl: {
      input: { resource_id: "r_test1234567", extend_by: "24h" },
      clientOverrides: { updateQURL: vi.fn().mockResolvedValue({ data: qurlFixture }) },
    },
    mint_link: {
      input: { resource_id: "r_test1234567" },
      clientOverrides: {
        mintLink: vi.fn().mockResolvedValue({ data: sampleMintLinkOutput() }),
      },
    },
    share_by_crid: {
      input: { crid: "crid_test" },
      clientOverrides: {
        shareByCRID: vi.fn().mockResolvedValue({ data: sampleShareCRIDOutput() }),
      },
    },
    batch_create_qurls: {
      input: { items: [{ target_url: "https://example.com", name: "Test share" }] },
      clientOverrides: { batchCreate: vi.fn().mockResolvedValue(sampleBatchCreateOutput()) },
    },
    revoke_qurl_token: {
      input: { resource_id: "r_test1234567", qurl_id: "q_abcdef12345" },
      clientOverrides: { revokeQurlToken: vi.fn().mockResolvedValue(undefined) },
    },
    update_qurl_token: {
      input: { resource_id: "r_test1234567", qurl_id: "q_abcdef12345", extend_by: "24h" },
      clientOverrides: {
        updateQurlToken: vi.fn().mockResolvedValue({
          data: sampleAccessToken({ qurl_id: "q_abcdef12345" }),
        }),
      },
    },
    list_access_rules: {
      input: {},
      clientOverrides: {
        getAccessRules: vi.fn().mockResolvedValue({
          account_id: "acct-test",
          version: 1,
          items: [{ id: "11111111-1111-4111-8111-111111111111", name: "Team", mode: "review" }],
          built_ins: [{ id: "builtin.public", name: "Anyone with the link", mode: "public" }],
          quick_share_rule_id: "review",
        }),
      },
    },
    list_qurl_sessions: {
      input: { resource_id: "r_test1234567" },
      clientOverrides: {
        listResourceSessions: vi.fn().mockResolvedValue({
          data: [sampleSession()],
          meta: { request_id: "req_sessions" },
        }),
      },
    },
    terminate_qurl_sessions: {
      input: { resource_id: "r_test1234567" },
      clientOverrides: {
        terminateAllResourceSessions: vi.fn().mockResolvedValue({
          data: { terminated: 2 },
          meta: { request_id: "req_term" },
        }),
      },
    },
    mint_uploaded_file_link: {
      input: { resource_id: "r_upload12345" },
      clientOverrides: {},
      setup: setupConnectorFixture,
    },
    upload_file_data_qurl: {
      input: {
        file_base64: uploadFixtureBase64,
        file_name: "sample.pdf",
        content_type: "application/pdf",
      },
      clientOverrides: {},
      setup: setupConnectorFixture,
    },
    upload_text_qurl: {
      input: {
        type: "markdown",
        content: "hello from qurl",
        file_name: "sample.txt",
      },
      clientOverrides: {},
      setup: setupConnectorFixture,
    },
    upload_file_qurl: {
      input: { file_path: uploadFixturePath },
      clientOverrides: {},
      setup: setupConnectorFixture,
    },
  };

  for (const [name, { input, clientOverrides, textIsJson = true, setup }] of Object.entries(
    cases,
  )) {
    it(`${name} structuredContent validates against outputSchema`, async () => {
      const factory = factoryByName.get(name);
      if (!factory) throw new Error(`Unknown tool ${name}`);
      const tool = factory(makeMockClient(clientOverrides), { mode: "stdio" });
      const cleanup = setup?.();

      try {
        const parsedInput = await tool.inputSchema.parseAsync(input);
        expect(await tool.inputSchema.parseAsync(parsedInput)).toEqual(parsedInput);
        const result = await tool.handler(input);

        expect(result.structuredContent).toBeDefined();
        if (textIsJson) {
          expect(result.structuredContent).toEqual(JSON.parse(result.content[0].text));
        }
        const parsed = tool.outputSchema.safeParse(result.structuredContent);
        expect(parsed.success).toBe(true);
      } finally {
        cleanup?.();
      }
    });
  }

  it("covers every registered tool", () => {
    expect(new Set(Object.keys(cases))).toEqual(new Set(tools.map((t) => t.name)));
  });
});
