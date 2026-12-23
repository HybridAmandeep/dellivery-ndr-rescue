import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Env } from "../src/worker/env";
import { createFakeD1 } from "./helpers/fake-d1";
import { FakeTmsServer, makeSampleNdrEvent } from "./helpers/fake-tms";
import { clearInMemoryRateLimits } from "../src/worker/tms/client";
import { pollNdrFeed, runScheduledTick } from "../src/worker/jobs/poller";
import {
  getOrCreateConversation,
  getShipmentById,
  listTimelineEvents,
  updateConversation,
  updateShipment,
  upsertShipmentFromTms,
} from "../src/worker/db/repo";

interface QueryCounters {
  readStatements: number;
  writeStatements: number;
  rowsWritten: number;
  shipmentWrites: number;
  tenantWrites: number;
  rateLimitWrites: number;
}

function wrapWithCounters(rawDb: D1Database): { db: D1Database; counters: QueryCounters; reset: () => void } {
  const counters: QueryCounters = {
    readStatements: 0,
    writeStatements: 0,
    rowsWritten: 0,
    shipmentWrites: 0,
    tenantWrites: 0,
    rateLimitWrites: 0,
  };

  const reset = () => {
    counters.readStatements = 0;
    counters.writeStatements = 0;
    counters.rowsWritten = 0;
    counters.shipmentWrites = 0;
    counters.tenantWrites = 0;
    counters.rateLimitWrites = 0;
  };

  const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const upper = sql.trim().toUpperCase();
    const recordWrite = (changes: number) => {
      if (upper.startsWith("INSERT") || upper.startsWith("UPDATE") || upper.startsWith("DELETE")) {
        counters.writeStatements += 1;
        counters.rowsWritten += changes;
        if (upper.includes("SHIPMENTS")) counters.shipmentWrites += changes;
        if (upper.includes("TENANTS")) counters.tenantWrites += changes;
        if (upper.includes("RATE_LIMITS")) counters.rateLimitWrites += changes;
      }
    };
    const proxy: Record<string, unknown> = {
      bind: (...args: unknown[]) => wrapStmt(stmt.bind(...args), sql),
      first: async (col?: string) => {
        counters.readStatements += 1;
        return col !== undefined ? stmt.first(col) : stmt.first();
      },
      all: async () => {
        counters.readStatements += 1;
        return stmt.all();
      },
      raw: async (opts?: { columnNames?: boolean }) => {
        counters.readStatements += 1;
        return opts ? stmt.raw(opts) : stmt.raw();
      },
      run: async () => {
        const res = await stmt.run();
        recordWrite(res.meta?.changes ?? 0);
        return res;
      },
    };
    return proxy as unknown as D1PreparedStatement;
  };

  const wrapped = {
    prepare: (sql: string) => wrapStmt(rawDb.prepare(sql), sql),
    batch: (stmts: D1PreparedStatement[]) => rawDb.batch(stmts),
    exec: (sql: string) => rawDb.exec(sql),
    dump: () => rawDb.dump(),
  } as unknown as D1Database;

  return { db: wrapped, counters, reset };
}

function makeEnv(db: D1Database, baseUrl: string): Env {
  return {
    DB: db,
    TMS_BASE_URL: baseUrl,
    TMS_API_KEY: "dlv_test_d1_usage_key_12345",
    TMS_TENANT_ID: "tenant_d1_test",
    EVAL_ENABLED: "false",
    POLL_INTERVAL_MINUTES: "10",
    POLL_MAX_PAGES: "3",
    REMINDER_DELAY_MINUTES: "15",
    ESCALATION_AFTER_REMINDER_MINUTES: "30",
    SESSION_SECRET: "d1-usage-test-secret-0123456789",
  };
}

describe("D1 write reduction, conditional upsert, and bounded polling", () => {
  let rawDb: D1Database & { close: () => void };

  beforeEach(() => {
    clearInMemoryRateLimits();
    rawDb = createFakeD1(true);
  });

  afterEach(() => {
    rawDb.close();
  });

  it("makes repeated identical polls a true no-op (0 shipment writes, 0 duplicate timeline events, updated_at preserved)", async () => {
    const events = Array.from({ length: 10 }, (_, i) =>
      makeSampleNdrEvent({
        ndr_id: `NDR-NOOP-${i}`,
        awb: `DLVNOOP${String(i).padStart(3, "0")}`,
        items: [{ name: "Shoe", qty: 1, price: 999 } as unknown as { name: string; qty: number; price: number }],
      })
    );
    const fakeTms = new FakeTmsServer({ ndrEvents: events });
    const { db, counters, reset } = wrapWithCounters(rawDb);
    const env = makeEnv(db, fakeTms.baseUrl);

    const p1 = await pollNdrFeed({
      db,
      env,
      tenantId: "tenant_d1_test",
      apiKey: env.TMS_API_KEY!,
      maxPages: 5,
      fetchFn: fakeTms.fetchFn,
      sleepFn: async () => {},
    });
    expect(p1.inserted).toBe(10);
    expect(p1.updated).toBe(0);
    const before = await getShipmentById(db, "tenant_d1_test", "tenant_d1_test:NDR-NOOP-0");
    expect(before).not.toBeNull();

    // Ensure clock advances so an unconditional updated_at write would be caught
    await new Promise((r) => setTimeout(r, 15));
    reset();

    // Reorder JSON keys in upstream items to verify canonical normalization avoids spurious updates
    const reordered = events.map((e) => ({
      ...e,
      items: [{ price: 999, qty: 1, name: "Shoe" } as unknown as { name: string; qty: number; price: number }],
    }));
    const fakeTms2 = new FakeTmsServer({ ndrEvents: reordered });

    const p2 = await pollNdrFeed({
      db,
      env,
      tenantId: "tenant_d1_test",
      apiKey: env.TMS_API_KEY!,
      maxPages: 5,
      fetchFn: fakeTms2.fetchFn,
      sleepFn: async () => {},
    });

    expect(p2.inserted).toBe(0);
    expect(p2.updated).toBe(0);
    expect(p2.skipped).toBe(10);
    expect(counters.shipmentWrites).toBe(0);
    expect(counters.tenantWrites).toBe(0);

    const after = await getShipmentById(db, "tenant_d1_test", "tenant_d1_test:NDR-NOOP-0");
    expect(after?.updated_at).toBe(before?.updated_at);
    const timeline = await listTimelineEvents(db, "tenant_d1_test", "tenant_d1_test:NDR-NOOP-0");
    expect(timeline).toHaveLength(1);
  });

  it("updates exactly one shipment when one upstream field changes and ignores missing timestamps", async () => {
    const events = [
      makeSampleNdrEvent({
        ndr_id: "NDR-TS-1",
        awb: "DLVTS001",
        cod_amount: 500,
        attempted_at: "",
      }),
      makeSampleNdrEvent({
        ndr_id: "NDR-TS-2",
        awb: "DLVTS002",
        cod_amount: 700,
        attempted_at: "",
      }),
    ];
    const { db, counters, reset } = wrapWithCounters(rawDb);
    const env = makeEnv(db, "https://tms.test");

    await pollNdrFeed({
      db,
      env,
      tenantId: "tenant_d1_test",
      apiKey: env.TMS_API_KEY!,
      fetchFn: new FakeTmsServer({ ndrEvents: events }).fetchFn,
      sleepFn: async () => {},
    });

    const firstRowBefore = await getShipmentById(db, "tenant_d1_test", "tenant_d1_test:NDR-TS-1");
    expect(firstRowBefore?.attempted_at).toBeTruthy();

    await new Promise((r) => setTimeout(r, 15));
    reset();

    // Missing attempted_at on poll 2 must NOT trigger writes; only cod_amount change on NDR-TS-2 writes!
    const changed = [
      { ...events[0], attempted_at: undefined as unknown as string },
      { ...events[1], attempted_at: undefined as unknown as string, cod_amount: 850 },
    ];
    const p2 = await pollNdrFeed({
      db,
      env,
      tenantId: "tenant_d1_test",
      apiKey: env.TMS_API_KEY!,
      fetchFn: new FakeTmsServer({ ndrEvents: changed }).fetchFn,
      sleepFn: async () => {},
    });

    expect(p2.inserted).toBe(0);
    expect(p2.updated).toBe(1);
    expect(p2.skipped).toBe(1);
    expect(counters.shipmentWrites).toBe(1);

    const row1After = await getShipmentById(db, "tenant_d1_test", "tenant_d1_test:NDR-TS-1");
    const row2After = await getShipmentById(db, "tenant_d1_test", "tenant_d1_test:NDR-TS-2");
    expect(row1After?.attempted_at).toBe(firstRowBefore?.attempted_at);
    expect(row1After?.updated_at).toBe(firstRowBefore?.updated_at);
    expect(row2After?.cod_amount).toBe(850);
  });

  it("preserves app-owned resolved status, payment_mode, address, and takeover state on upstream polls", async () => {
    const evt = makeSampleNdrEvent({
      ndr_id: "NDR-APP-1",
      awb: "DLVAPP001",
      payment_mode: "COD",
      address: { line1: "Old Street 1", landmark: "Old LM", city: "Bengaluru", pincode: "560001" },
    });
    const { db, counters, reset } = wrapWithCounters(rawDb);
    const env = makeEnv(db, "https://tms.test");

    const { shipment } = await upsertShipmentFromTms(db, "tenant_d1_test", evt);
    await updateShipment(db, "tenant_d1_test", shipment.id, {
      status: "resolved_prepaid",
      payment_mode: "prepaid",
      address_line1: "New Verified Flat 4B",
      scheduled_date: "2026-12-25",
      scheduled_slot: "morning",
    });
    const { conversation } = await getOrCreateConversation(db, {
      tenantId: "tenant_d1_test",
      shipmentId: shipment.id,
      awb: shipment.awb,
    });
    await updateConversation(db, conversation.id, "tenant_d1_test", { bot_paused: 1 });

    reset();
    const res = await upsertShipmentFromTms(db, "tenant_d1_test", evt);
    expect(res.inserted).toBe(false);
    expect(res.updated).toBe(false);
    expect(counters.shipmentWrites).toBe(0);
    expect(res.shipment.status).toBe("resolved_prepaid");
    expect(res.shipment.payment_mode).toBe("prepaid");
    expect(res.shipment.address_line1).toBe("New Verified Flat 4B");
    expect(res.shipment.scheduled_date).toBe("2026-12-25");
    expect(res.shipment.scheduled_slot).toBe("morning");
  });

  it("rotates cursor across all 6 pages while skipping polls on idle 2-minute ticks and preventing overlap", async () => {
    const events = Array.from({ length: 300 }, (_, i) =>
      makeSampleNdrEvent({
        ndr_id: `NDR-PG-${i}`,
        awb: `DLVPG${String(i).padStart(4, "0")}`,
      })
    );
    const fakeTms = new FakeTmsServer({ ndrEvents: events });
    const { db, counters, reset } = wrapWithCounters(rawDb);
    const env = makeEnv(db, fakeTms.baseUrl);
    const t0 = Date.parse("2026-12-24T00:00:00Z");

    // Tick 1 (00:00): polls pages 1, 2, 3 -> cursor moves to 4
    const tick1 = await runScheduledTick(env, { nowMs: t0, fetchFn: fakeTms.fetchFn, sleepFn: async () => {} });
    expect(tick1.polls).toHaveLength(1);
    expect(tick1.polls[0].pagesFetched).toBe(3);
    expect(tick1.polls[0].inserted).toBe(150);
    expect(tick1.polls[0].nextCursor).toBe(4);

    // Idle ticks at +2m, +4m, +6m, +8m: ZERO TMS polls, ZERO tenant/shipment/rateLimit writes!
    reset();
    for (const min of [2, 4, 6, 8]) {
      const idle = await runScheduledTick(env, {
        nowMs: t0 + min * 60_000,
        fetchFn: fakeTms.fetchFn,
        sleepFn: async () => {},
      });
      expect(idle.polls).toHaveLength(0);
      expect(idle.pollsSkippedInterval).toBe(1);
      expect(idle.sweeps).toHaveLength(1);
      expect(idle.retries).toHaveLength(1);
    }
    expect(counters.rowsWritten).toBe(0);
    expect(counters.shipmentWrites).toBe(0);
    expect(counters.tenantWrites).toBe(0);
    expect(counters.rateLimitWrites).toBe(0);

    // Concurrent overlapping ticks at +10m: only ONE claims the poll slot!
    const [ov1, ov2] = await Promise.all([
      runScheduledTick(env, { nowMs: t0 + 10 * 60_000, fetchFn: fakeTms.fetchFn, sleepFn: async () => {} }),
      runScheduledTick(env, { nowMs: t0 + 10 * 60_000, fetchFn: fakeTms.fetchFn, sleepFn: async () => {} }),
    ]);
    const ranPolls = [...ov1.polls, ...ov2.polls];
    expect(ranPolls).toHaveLength(1);
    expect(ranPolls[0].pagesFetched).toBe(3); // pages 1 (fresh), 4, 5
    expect(ranPolls[0].inserted).toBe(100);
    expect(ranPolls[0].nextCursor).toBe(6);

    // Tick at +20m: pages 1 (fresh) and 6 -> wraps cursor back to 1
    const tick3 = await runScheduledTick(env, {
      nowMs: t0 + 20 * 60_000,
      fetchFn: fakeTms.fetchFn,
      sleepFn: async () => {},
    });
    expect(tick3.polls).toHaveLength(1);
    expect(tick3.polls[0].inserted).toBe(50);
    expect(tick3.polls[0].nextCursor).toBe(1);

    // All 300 open NDRs across all 6 pages are now stored!
    const countRow = await rawDb
      .prepare("SELECT COUNT(*) as c FROM shipments WHERE tenant_id = 'tenant_d1_test'")
      .first<{ c: number }>();
    expect(countRow?.c).toBe(300);

    // Steady-state poll tick (+30m) on identical pages 1,2,3 -> 0 shipment writes!
    reset();
    const tick4 = await runScheduledTick(env, {
      nowMs: t0 + 30 * 60_000,
      fetchFn: fakeTms.fetchFn,
      sleepFn: async () => {},
    });
    expect(tick4.polls).toHaveLength(1);
    expect(tick4.polls[0].inserted).toBe(0);
    expect(tick4.polls[0].updated).toBe(0);
    expect(counters.shipmentWrites).toBe(0);
    expect(counters.tenantWrites).toBe(2); // 1 poll claim + 1 cursor advance (pages 1..3 -> 4)
  });
});
