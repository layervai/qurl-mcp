import type { SignedLink } from "../signed-link.js";
import { describe, it, expect, expectTypeOf } from "vitest";
import type { z } from "zod";
import type { EmailDeliveryResult } from "../email-types.js";
import type {
  AccessToken,
  BatchCreateOutput,
  CreateQURLData,
  ListQURLsOutput,
  MintLinkOutput,
  QURL,
  ResolveOutput,
  SessionListOutput,
  ShareCRIDOutput,
} from "../client.js";
import {
  accessTokenOutputSchema,
  batchCreateOutputSchema,
  createQurlOutputSchema,
  listQurlSessionsOutputSchema,
  listQurlsOutputSchema,
  mintLinkOutputSchema,
  shareByCRIDOutputSchema,
  qurlSchema,
  resolveQurlOutputSchema,
  updateQurlTokenOutputSchema,
  uploadFileQurlOutputSchema,
} from "../tools/output-schemas.js";
import { sampleAccessToken, sampleQURL } from "./helpers.js";

// Lock each Zod output schema to its corresponding client interface so a
// incompatible known fields on either side break compilation; extra API fields remain open. The MCP-spec-drift workflow
// covers external (API <-> snapshot) drift; this guards internal
// (client.ts <-> output-schemas.ts) drift.
//
// `deleteQurlOutputSchema` is intentionally omitted (no client-side
// interface — the client returns `Promise<void>` and the handler
// synthesizes the payload).
// Compare declared fields without the loose response objects' unknown-key index signature.
type KnownFields<T> = T extends (infer Item)[]
  ? KnownFields<Item>[]
  : T extends object
    ? { [K in keyof T as string extends K ? never : K]: KnownFields<T[K]> }
    : T;

describe("output schema <-> client type alignment", () => {
  it("shareByCRIDOutputSchema matches ShareCRIDOutput", () => {
    expectTypeOf<
      KnownFields<z.infer<typeof shareByCRIDOutputSchema>>
    >().toEqualTypeOf<ShareCRIDOutput>();
  });
  it("qurlSchema matches QURL", () => {
    expectTypeOf<KnownFields<z.infer<typeof qurlSchema>>>().toEqualTypeOf<QURL>();
  });

  it("retains private resource policy metadata", () => {
    const resource = {
      ...sampleQURL(),
      crid: "resource-crid",
      private: true,
      consumer_access: { mode: "contract", version: 2, contract_id: "paid-access" },
    };
    expect(qurlSchema.parse(resource)).toEqual(resource);
    expect(
      qurlSchema.parse({
        ...resource,
        consumer_access: { mode: "future_mode", invitation_token: "must-not-leak" },
      }).consumer_access,
    ).toEqual({ mode: "future_mode" });
  });

  it("createQurlOutputSchema matches CreateQURLData", () => {
    type CreateToolOutput = Omit<CreateQURLData, "qurl_site" | "expires_at"> &
      Partial<Pick<CreateQURLData, "qurl_site" | "expires_at">> & {
        email_delivery?: EmailDeliveryResult;
      };
    type SchemaOutput = z.infer<typeof createQurlOutputSchema>;
    expectTypeOf<SchemaOutput>().toMatchTypeOf<CreateToolOutput>();
    expectTypeOf<CreateToolOutput>().toMatchTypeOf<SchemaOutput>();
  });

  it("listQurlsOutputSchema matches ListQURLsOutput", () => {
    expectTypeOf<
      KnownFields<z.infer<typeof listQurlsOutputSchema>>
    >().toEqualTypeOf<ListQURLsOutput>();
  });

  it("resolveQurlOutputSchema covers legacy grants and signed browser links", () => {
    expectTypeOf<KnownFields<z.infer<typeof resolveQurlOutputSchema>>>().toEqualTypeOf<
      KnownFields<Partial<ResolveOutput & SignedLink> & { target_url: string }>
    >();
  });

  it("mintLinkOutputSchema matches MintLinkOutput", () => {
    type MintLinkToolOutput = Omit<MintLinkOutput, "expires_at"> &
      Partial<Pick<MintLinkOutput, "expires_at">> & {
        email_delivery?: EmailDeliveryResult;
      };
    type SchemaOutput = z.infer<typeof mintLinkOutputSchema>;
    expectTypeOf<SchemaOutput>().toMatchTypeOf<MintLinkToolOutput>();
    expectTypeOf<MintLinkToolOutput>().toMatchTypeOf<SchemaOutput>();
  });

  it("allows upload mint responses to omit expires_at like mint_link", () => {
    expect(
      uploadFileQurlOutputSchema.safeParse({
        resource_id: "r_upload12345",
        qurl_id: "q_upload12345",
        qurl_link: "https://qurl.link/#at_upload",
        file_name: "sample.pdf",
        content_type: "application/pdf",
        size_bytes: 123,
      }).success,
    ).toBe(true);
  });

  it("accessTokenOutputSchema matches AccessToken", () => {
    expectTypeOf<
      KnownFields<z.infer<typeof accessTokenOutputSchema>>
    >().toEqualTypeOf<AccessToken>();
  });

  it("updateQurlTokenOutputSchema matches AccessToken", () => {
    expectTypeOf<
      KnownFields<z.infer<typeof updateQurlTokenOutputSchema>>
    >().toEqualTypeOf<AccessToken>();
  });

  it("accepts sparse QurlSummary responses allowed by the OpenAPI spec", () => {
    const sparse = { qurl_id: "q_sparse12345", status: "active" };
    expect(accessTokenOutputSchema.parse(sparse)).toEqual(sparse);
    expect(updateQurlTokenOutputSchema.parse(sparse)).toEqual(sparse);
  });

  it("listQurlSessionsOutputSchema matches SessionListOutput", () => {
    expectTypeOf<
      KnownFields<z.infer<typeof listQurlSessionsOutputSchema>>
    >().toEqualTypeOf<SessionListOutput>();
  });

  it("batchCreateOutputSchema matches the flattened BatchCreateOutput.data + request_id", () => {
    // Schema flattens the `{ data, meta }` envelope; assert against the
    // flattened shape so a new field on `BatchCreateOutput.data` is a
    // compile error here.
    type FlatBatchPayload = BatchCreateOutput["data"] & { request_id?: string };
    type SchemaPayload = z.infer<typeof batchCreateOutputSchema>;
    expectTypeOf<SchemaPayload>().toMatchTypeOf<FlatBatchPayload>();
    expectTypeOf<FlatBatchPayload>().toMatchTypeOf<SchemaPayload>();
  });
});

// `.catch("unknown")` lets the schema absorb a future API value the spec
// snapshot doesn't enumerate (e.g. "expired", "pending") instead of
// hard-failing structuredContent validation between weekly drift runs.
// Lock the behavior in so a future "fix" that removes the .catch trips
// these tests instead of silently breaking hosts.
describe("qurlSchema.status drift tolerance", () => {
  it("accepts connector-owned rows that omit target_url", () => {
    const withoutTargetURL: Record<string, unknown> = { ...sampleQURL() };
    delete withoutTargetURL.target_url;
    const parsed = qurlSchema.parse(withoutTargetURL);
    expect(parsed.target_url).toBeUndefined();
  });

  it("accepts 'active', 'revoked', and 'expired' as-is", () => {
    // "expired" round-trips because api-spec/qurls.yaml's
    // `QurlData.properties.status` description documents it as a real
    // lifecycle value despite the spec's `enum:` line missing it.
    // Coercing it to the drift sentinel would lose semantics agents
    // care about.
    expect(qurlSchema.parse(sampleQURL({ status: "active" })).status).toBe("active");
    expect(qurlSchema.parse(sampleQURL({ status: "revoked" })).status).toBe("revoked");
    expect(qurlSchema.parse(sampleQURL({ status: "expired" })).status).toBe("expired");
  });

  it("coerces an unrecognized status to 'unknown' via .catch()", () => {
    // QURL.status doesn't include "pending" — the fixture deliberately
    // violates the type to stand in for an API response with a
    // future-added enum value. @ts-expect-error documents the violation
    // at the source and would itself fail if QURL.status ever widens to
    // accept "pending" (at which point this test should be revisited).
    // @ts-expect-error simulating an out-of-spec API value
    const status: QURL["status"] = "pending";
    const parsed = qurlSchema.parse({ ...sampleQURL(), status });
    expect(parsed.status).toBe("unknown");
  });

  it("coerces null / wrong-type / missing status to 'unknown' via .catch()", () => {
    // `.catch()` triggers on ANY parse failure for the field — not just
    // unrecognized enum strings. Lock that broader scope in so a future
    // refactor that narrows the catch (e.g. via a custom handler that
    // only coerces strings) trips this test rather than silently hard-
    // failing structuredContent for null/wrong-type values an upstream
    // bug might emit.
    // @ts-expect-error simulating null on a string-enum field
    const nullStatus: QURL["status"] = null;
    expect(qurlSchema.parse({ ...sampleQURL(), status: nullStatus }).status).toBe("unknown");
    // @ts-expect-error simulating a non-string value
    const numericStatus: QURL["status"] = 42;
    expect(qurlSchema.parse({ ...sampleQURL(), status: numericStatus }).status).toBe("unknown");
    const withoutStatus: Record<string, unknown> = { ...sampleQURL() };
    delete withoutStatus.status;
    expect(qurlSchema.parse(withoutStatus).status).toBe("unknown");
  });

  it("accepts the documented access-token statuses on the nested array", () => {
    // Symmetric pass-through assertion for the wider nested enum.
    // Cheap insurance against an enum typo on accessTokenSchema.
    // `satisfies` gives drift insurance: removing one of these from
    // AccessToken["status"] (e.g. dropping "consumed") fails compilation
    // here instead of letting the test silently miss a documented value.
    const documented = [
      "active",
      "consumed",
      "expired",
      "revoked",
    ] as const satisfies ReadonlyArray<AccessToken["status"]>;
    for (const s of documented) {
      const parsed = qurlSchema.parse({
        ...sampleQURL(),
        qurls: [sampleAccessToken({ status: s })],
      });
      expect(parsed.qurls).toHaveLength(1);
      expect(parsed.qurls?.[0].status).toBe(s);
    }
  });

  it("coerces nested access-token unrecognized status to 'unknown' via .catch()", () => {
    // The API side has 4 status values today (active/consumed/expired/
    // revoked); a future-added value would otherwise hard-fail nested
    // `qurls` parse. Lock the behavior in symmetrically so a refactor
    // that strips .catch from accessTokenSchema also fails this test.
    // @ts-expect-error simulating an out-of-spec API value on the nested token
    const status: AccessToken["status"] = "future-state";
    const parsed = qurlSchema.parse({
      ...sampleQURL(),
      qurls: [sampleAccessToken({ status })],
    });
    expect(parsed.qurls).toHaveLength(1);
    expect(parsed.qurls?.[0].status).toBe("unknown");
  });

  it("survives schema composition through listQurlsOutputSchema", () => {
    // qurlSchema is referenced (not inlined) by listQurlsOutputSchema, so
    // .catch() should propagate through composition. Guard against a
    // future refactor that inlines or re-shapes the field at the list
    // boundary.
    // @ts-expect-error simulating an out-of-spec API value through the list envelope
    const status: QURL["status"] = "pending";
    const parsed = listQurlsOutputSchema.parse({
      data: [
        {
          ...sampleQURL(),
          status,
        },
      ],
      meta: { has_more: false },
    });
    expect(parsed.data[0].status).toBe("unknown");
  });
});
