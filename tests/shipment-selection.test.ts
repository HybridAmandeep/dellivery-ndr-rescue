import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Env } from "../src/worker/env";
import { createApp } from "../src/worker/index";
import { createFakeD1 } from "./helpers/fake-d1";
import { FakeTmsServer, makeSampleNdrEvent } from "./helpers/fake-tms";

function makeEnv(db: D1Database, baseUrl: string): Env {
  return {
    DB: db,
    TMS_BASE_URL: baseUrl,
    TMS_API_KEY: "dlv_test_selection_key_12345",
    TMS_TENANT_ID: "tenant_selection_test",
    EVAL_ENABLED: "false",
    OPS_USERNAME: "ops",
    OPS_PASSWORD: "test-ops-password",
    SESSION_SECRET: "selection-test-session-secret-0123456789",
  };
}

describe("Shipment selection regression tests", () => {
  let db: D1Database & { close: () => void };
  let fakeTms: FakeTmsServer;
  let env: Env;
  let app: ReturnType<typeof createApp>;

  const shipments = [
    { ndr_id: "NDR-S1", awb: "DLVSEL0001", brand: "Wakefit", reason_code: "CUSTOMER_NOT_REACHABLE" },
    { ndr_id: "NDR-S2", awb: "DLVSEL0002", brand: "boAt", reason_code: "COD_NOT_READY" },
    { ndr_id: "NDR-S3", awb: "DLVSEL0003", brand: "Plum", reason_code: "ADDRESS_ISSUE" },
    { ndr_id: "NDR-S4", awb: "DLVSEL0004", brand: "Snitch", reason_code: "CUSTOMER_REFUSED" },
  ];

  beforeEach(() => {
    db = createFakeD1(true) as typeof db;
    fakeTms = new FakeTmsServer({
      ndrEvents: shipments.map((s) => makeSampleNdrEvent(s)),
    });
    env = makeEnv(db, fakeTms.baseUrl);
    app = createApp({ fetchFn: fakeTms.fetchFn });
  });

  afterEach(() => {
    db.close();
  });

  it("maps all 4 Ops Queue rows to distinct conversation_ids and exact matching case details", async () => {
    const openedIds: Array<{ awb: string; id: string; brand: string }> = [];
    for (const s of shipments) {
      const res = await app.request(
        "/api/chat/conversations",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ awb: s.awb }),
        },
        env
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { id: string; awb: string; shipment: { awb: string; brand: string } };
      expect(body.awb).toBe(s.awb);
      expect(body.shipment.awb).toBe(s.awb);
      expect(body.shipment.brand).toBe(s.brand);
      openedIds.push({ awb: s.awb, id: body.id, brand: s.brand });
    }

    // All 4 conversation IDs must be unique
    expect(new Set(openedIds.map((x) => x.id)).size).toBe(4);

    // Ops queue returns all 4 with matching AWB & conversation_id
    const qRes = await app.request(
      "/api/ops/queue",
      { headers: { Authorization: "Bearer test-ops-password" } },
      env
    );
    expect(qRes.status).toBe(200);
    const { items } = (await qRes.json()) as { items: Array<{ conversation_id: string; awb: string; brand: string }> };
    expect(items).toHaveLength(4);

    // Fetching each case by its exact conversation_id returns that exact shipment
    for (const expected of openedIds) {
      const dRes = await app.request(
        `/api/ops/cases/${encodeURIComponent(expected.id)}`,
        { headers: { Authorization: "Bearer test-ops-password" } },
        env
      );
      expect(dRes.status).toBe(200);
      const detail = (await dRes.json()) as {
        conversation: { id: string; awb: string; shipment: { awb: string; brand: string } };
      };
      expect(detail.conversation.id).toBe(expected.id);
      expect(detail.conversation.awb).toBe(expected.awb);
      expect(detail.conversation.shipment.awb).toBe(expected.awb);
      expect(detail.conversation.shipment.brand).toBe(expected.brand);
    }
  });

  it("returns 404 for unknown Ops case ID instead of falling back to another shipment", async () => {
    await app.request(
      "/api/chat/conversations",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ awb: "DLVSEL0001" }),
      },
      env
    );

    const res = await app.request(
      "/api/ops/cases/conv_does_not_exist_999",
      { headers: { Authorization: "Bearer test-ops-password" } },
      env
    );
    expect(res.status).toBe(404);
  });

  it("never falls back to ndrPage.data[0] when TMS returns a different AWB for an unknown AWB request", async () => {
    // Simulate a buggy/loose TMS that ignores ?awb= and returns shipment #1 regardless
    const looseFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/v1/ndr")) {
        return new Response(
          JSON.stringify({
            data: [makeSampleNdrEvent({ ndr_id: "NDR-OTHER", awb: "DLVOTHER0001", brand: "OtherBrand" })],
            page: 1,
            per_page: 50,
            total: 1,
            next_page: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    };
    const looseApp = createApp({ fetchFn: looseFetch });

    const res = await looseApp.request(
      "/api/chat/conversations",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ awb: "DLVUNKNOWN999" }),
      },
      env
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error?.toLowerCase()).toContain("not found");
  });

  it("keeps React UI free of hardcoded Stitch preview AWBs and guards against stale async responses", () => {
    const files = [
      "src/web/components/CustomerChatView.tsx",
      "src/web/components/OpsQueueView.tsx",
      "src/web/components/OpsCaseDetailView.tsx",
      "src/web/App.tsx",
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(process.cwd(), rel), "utf8");
      expect(src).not.toContain("DLV-7310-IN");
      expect(src).not.toContain("DLV-8492-IN");
      expect(src).not.toMatch(/href=["'][^"']*OpsCaseDetail\.html/);
      expect(src).not.toMatch(/href=["'][^"']*CustomerChat\.html/);
    }

    const chatSrc = readFileSync(resolve(process.cwd(), "src/web/components/CustomerChatView.tsx"), "utf8");
    expect(chatSrc).toContain("activeReqIdRef");
    const detailSrc = readFileSync(resolve(process.cwd(), "src/web/components/OpsCaseDetailView.tsx"), "utf8");
    expect(detailSrc).toContain("activeReqIdRef");
    expect(detailSrc).toContain("/chat/${encodeURIComponent(shipment.awb)}");
    const queueSrc = readFileSync(resolve(process.cwd(), "src/web/components/OpsQueueView.tsx"), "utf8");
    expect(queueSrc).toContain("/ops/cases/${encodeURIComponent(row.conversation_id)}");
    expect(queueSrc).toContain("/chat/${encodeURIComponent(selectedItem.awb)}");
    expect(queueSrc).toContain("queueReqIdRef");
  });
});
