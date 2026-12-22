import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  BrandSettings,
  OpsKpiSummary,
  OpsQueueItem,
  SupportedLanguage,
} from "@shared/contracts";
import {
  ApiError,
  checkOpsSession,
  fetchOpsBrands,
  fetchOpsKpis,
  fetchOpsQueue,
  opsLogin,
  opsLogout,
  toggleOpsTakeover,
  triggerOpsPollNow,
  updateOpsBrand,
} from "../api";
import {
  formatCostInr,
  formatLanguageLabel,
  formatReasonCode,
  formatRelativeTime,
  getShipmentStatusMeta,
} from "../format";
import { navigate } from "../router";
import { StatusBadge } from "./StatusBadge";

const STATUS_OPTIONS = [
  "all",
  "open",
  "contacted",
  "pending_confirmation",
  "pending_write",
  "resolved_reattempt",
  "resolved_address",
  "resolved_prepaid",
  "resolved_rto",
  "escalated",
  "opted_out",
  "closed_polite",
];

const REASON_OPTIONS = [
  "all",
  "CUSTOMER_NOT_REACHABLE",
  "ADDRESS_ISSUE",
  "FUTURE_DELIVERY_REQUESTED",
  "CUSTOMER_REFUSED",
  "COD_NOT_READY",
];

const ALL_LANGS: SupportedLanguage[] = ["en", "hinglish", "hi", "ta"];
const ALL_ACTIONS: Array<"reattempt" | "address" | "payment_mode" | "rto"> = [
  "reattempt",
  "address",
  "payment_mode",
  "rto",
];

export function OpsQueueView() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);

  // Login form state
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  // Dashboard data
  const [kpis, setKpis] = useState<OpsKpiSummary | null>(null);
  const [showDefinitions, setShowDefinitions] = useState(false);
  const [queue, setQueue] = useState<OpsQueueItem[]>([]);
  const [brands, setBrands] = useState<BrandSettings[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Filters
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [reasonFilter, setReasonFilter] = useState("all");
  const [langFilter, setLangFilter] = useState("all");
  const [brandFilter, setBrandFilter] = useState("all");
  const [botPausedOnly, setBotPausedOnly] = useState(false);

  // Poll action state
  const [pollBusy, setPollBusy] = useState(false);
  const [pollFeedback, setPollFeedback] = useState<{ tone: "olive" | "brick"; text: string } | null>(
    null
  );
  const [liveConnected, setLiveConnected] = useState(false);
  const [auditModalOpen, setAuditModalOpen] = useState(false);
  const [auditLogs, setAuditLogs] = useState<Array<{ id: string; actor: string; action: string; target_id: string; created_at: string }>>([]);
  const [analytics, setAnalytics] = useState<{ response_rate_pct: number; ai_handled_count: number; human_handled_count: number; estimated_rto_savings_min_inr: number; estimated_rto_savings_max_inr: number; savings_note: string } | null>(null);

  // Quick takeover state in side preview
  const [takeoverBusy, setTakeoverBusy] = useState(false);

  // Brand settings modal
  const [brandModalOpen, setBrandModalOpen] = useState(false);
  const [editingBrand, setEditingBrand] = useState<BrandSettings | null>(null);
  const [brandSaveBusy, setBrandSaveBusy] = useState(false);
  const [brandFeedback, setBrandFeedback] = useState<{ tone: "olive" | "brick"; text: string } | null>(
    null
  );
  const queueReqIdRef = useRef<number>(0);

  const loadData = useCallback(async () => {
    const reqId = ++queueReqIdRef.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const [kpiRes, queueRes, brandRes] = await Promise.all([
        fetchOpsKpis(),
        fetchOpsQueue({
          search,
          status: statusFilter,
          reason_code: reasonFilter,
          language: langFilter,
          brand: brandFilter,
          bot_paused: botPausedOnly,
        }),
        fetchOpsBrands().catch(() => [] as BrandSettings[]),
      ]);
      if (reqId !== queueReqIdRef.current) return;
      setAuthenticated(true);
      setKpis(kpiRes);
      setQueue(queueRes);
      if (brandRes.length > 0) {
        setBrands(brandRes);
      }
      setSelectedId((prev) => {
        if (prev && queueRes.some((item) => item.conversation_id === prev)) return prev;
        return queueRes[0]?.conversation_id || null;
      });
    } catch (err) {
      if (reqId !== queueReqIdRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        setAuthenticated(false);
      } else {
        setErrorMsg(err instanceof Error ? err.message : "Failed to load ops queue.");
      }
    } finally {
      if (reqId === queueReqIdRef.current) {
        setLoading(false);
        setAuthChecked(true);
      }
    }
  }, [search, statusFilter, reasonFilter, langFilter, brandFilter, botPausedOnly]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const me = await checkOpsSession();
        if (cancelled) return;
        setAuthenticated(me.authenticated);
      } catch {
        if (!cancelled) setAuthenticated(false);
      } finally {
        if (!cancelled) setAuthChecked(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (authenticated) {
      void loadData();
      fetch("/api/ops/analytics", { credentials: "same-origin" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (d) setAnalytics(d); })
        .catch(() => {});
    }
  }, [authenticated, loadData]);

  // Real-time SSE updates from /api/ops/stream (gracefully reconnects if disconnected)
  useEffect(() => {
    if (!authenticated || typeof EventSource === "undefined") return;
    const es = new EventSource("/api/ops/stream");
    es.onopen = () => setLiveConnected(true);
    es.onerror = () => setLiveConnected(false);
    es.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data) as { type?: string };
        if (data.type && data.type !== "heartbeat" && data.type !== "connected") {
          void loadData();
        }
      } catch {
        // ignore malformed frames
      }
    };
    return () => {
      es.close();
      setLiveConnected(false);
    };
  }, [authenticated, loadData]);

  useEffect(() => {
    if (!brandModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setBrandModalOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [brandModalOpen]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginBusy(true);
    setLoginError(null);
    try {
      await opsLogin(username.trim(), password);
      setPassword("");
      setAuthenticated(true);
      await loadData();
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : "Invalid credentials.");
    } finally {
      setLoginBusy(false);
    }
  };

  const handleLogout = async () => {
    try {
      await opsLogout();
    } finally {
      setAuthenticated(false);
      setKpis(null);
      setQueue([]);
    }
  };

  const handlePollNow = async () => {
    setPollBusy(true);
    setPollFeedback(null);
    try {
      const res = await triggerOpsPollNow();
      const poll = res.poll || {};
      const rem = res.reminders || {};
      const parts: string[] = [];
      for (const [k, v] of Object.entries(poll)) {
        if (typeof v === "number") parts.push(`${k.replace(/_/g, " ")}: ${v}`);
      }
      for (const [k, v] of Object.entries(rem)) {
        if (typeof v === "number") parts.push(`${k.replace(/_/g, " ")}: ${v}`);
      }
      setPollFeedback({
        tone: "olive",
        text:
          parts.length > 0
            ? `Poll complete — ${parts.join(" · ")}`
            : "Poll & reminder sweep completed.",
      });
      await loadData();
    } catch (err) {
      setPollFeedback({
        tone: "brick",
        text: err instanceof Error ? err.message : "Poll failed.",
      });
    } finally {
      setPollBusy(false);
    }
  };

  const handleQuickTakeover = async (item: OpsQueueItem) => {
    setTakeoverBusy(true);
    setErrorMsg(null);
    try {
      await toggleOpsTakeover(item.conversation_id, !item.bot_paused);
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not update bot pause state.");
    } finally {
      setTakeoverBusy(false);
    }
  };

  const openBrandSettings = async () => {
    setBrandFeedback(null);
    setBrandModalOpen(true);
    try {
      const list = await fetchOpsBrands();
      setBrands(list);
      setEditingBrand((prev) => {
        if (prev && list.some((b) => b.brand === prev.brand)) {
          return list.find((b) => b.brand === prev.brand) || list[0] || null;
        }
        return list[0] || null;
      });
    } catch (err) {
      setBrandFeedback({
        tone: "brick",
        text: err instanceof Error ? err.message : "Failed to load brand settings.",
      });
    }
  };

  const handleSaveBrand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingBrand) return;
    setBrandSaveBusy(true);
    setBrandFeedback(null);
    try {
      const updated = await updateOpsBrand(editingBrand.brand, {
        tone: editingBrand.tone,
        allowed_languages: editingBrand.allowed_languages,
        allowed_actions: editingBrand.allowed_actions,
        max_ai_cost_inr: Number(editingBrand.max_ai_cost_inr),
        reminder_delay_minutes: Number(editingBrand.reminder_delay_minutes),
      });
      setBrands((prev) => prev.map((b) => (b.brand === updated.brand ? updated : b)));
      setEditingBrand(updated);
      setBrandFeedback({ tone: "olive", text: `Saved settings for ${updated.brand}.` });
    } catch (err) {
      setBrandFeedback({
        tone: "brick",
        text: err instanceof Error ? err.message : "Failed to save brand settings.",
      });
    } finally {
      setBrandSaveBusy(false);
    }
  };

  const brandNames = useMemo(() => {
    const set = new Set<string>();
    brands.forEach((b) => set.add(b.brand));
    queue.forEach((q) => set.add(q.brand));
    return Array.from(set).sort();
  }, [brands, queue]);

  const selectedItem = useMemo(
    () => queue.find((item) => item.conversation_id === selectedId) || queue[0] || null,
    [queue, selectedId]
  );

  // Loading auth gate
  if (!authChecked) {
    return (
      <div className="min-h-screen bg-warm-paper flex items-center justify-center p-gutter-md">
        <div className="bg-surface border border-outline rounded-md px-gutter-lg py-gutter-md flex items-center gap-gutter-sm">
          <span className="material-symbols-outlined text-[20px] text-on-surface-muted animate-spin" aria-hidden="true">
            progress_activity
          </span>
          <span className="font-body text-body-md text-on-surface-muted">Checking Ops session…</span>
        </div>
      </div>
    );
  }

  // Protected Login View
  if (!authenticated) {
    return (
      <div className="min-h-screen bg-warm-paper flex flex-col">
        <header className="bg-surface border-b border-outline px-gutter-lg py-gutter-sm flex items-center justify-between gap-gutter-md">
          <div className="flex items-center gap-gutter-sm">
            <span className="material-symbols-outlined text-[20px] text-primary" aria-hidden="true">
              package_2
            </span>
            <span className="font-headline text-headline-md text-on-surface">Dellivery NDR Rescue</span>
          </div>
          <a
            href="/chat"
            onClick={(e) => {
              e.preventDefault();
              navigate("/chat");
            }}
            className="font-label text-label-lg text-primary underline underline-offset-2"
          >
            Customer Chat
          </a>
        </header>

        <main className="flex-1 flex items-center justify-center p-gutter-md">
          <form
            onSubmit={(e) => void handleLogin(e)}
            className="w-full max-w-sm bg-surface border border-outline rounded-md overflow-hidden"
          >
            <div className="px-gutter-md py-gutter-sm bg-surface-muted border-b border-outline flex items-center justify-between">
              <span className="font-mono text-mono-md text-on-surface">OPS CONSOLE</span>
              <StatusBadge label="Protected" tone="neutral" icon="lock" />
            </div>

            <div className="p-gutter-lg flex flex-col gap-gutter-md">
              <div className="flex flex-col gap-gutter-xs">
                <h1 className="font-headline text-headline-md text-on-surface">Sign in to NDR Queue</h1>
                <p className="font-body text-body-sm text-on-surface-muted">
                  Authorized operations personnel only. Session cookie stays on this origin.
                </p>
              </div>

              {loginError && (
                <div
                  role="alert"
                  className="bg-surface-brick border border-brick rounded p-gutter-sm flex items-start gap-gutter-xs"
                >
                  <span className="material-symbols-outlined text-[18px] text-brick shrink-0" aria-hidden="true">
                    error
                  </span>
                  <span className="font-body text-body-sm text-on-surface-brick">{loginError}</span>
                </div>
              )}

              <label className="flex flex-col gap-gutter-xs">
                <span className="font-label text-label-lg text-on-surface">Username</span>
                <input
                  type="text"
                  autoComplete="username"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  className="w-full min-h-[44px] px-gutter-sm bg-surface border border-outline-strong rounded font-body text-body-md"
                />
              </label>

              <label className="flex flex-col gap-gutter-xs">
                <span className="font-label text-label-lg text-on-surface">Password</span>
                <input
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full min-h-[44px] px-gutter-sm bg-surface border border-outline-strong rounded font-body text-body-md"
                />
              </label>

              <button
                type="submit"
                disabled={loginBusy}
                className="w-full min-h-[44px] bg-primary hover:bg-primary-hover text-on-primary rounded font-label text-label-lg disabled:opacity-50"
              >
                {loginBusy ? "Signing in…" : "Sign in"}
              </button>
            </div>
          </form>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-warm-paper text-on-surface flex flex-col">
      {/* Ops Shell Header (matches OpsQueue.html) */}
      <header className="bg-surface border-b border-outline px-gutter-md lg:px-gutter-lg py-gutter-sm flex flex-wrap items-center justify-between gap-gutter-sm">
        <div className="flex flex-wrap items-center gap-gutter-md min-w-0">
          <div className="flex items-center gap-gutter-sm">
            <span className="material-symbols-outlined text-[20px] text-primary" aria-hidden="true">
              package_2
            </span>
            <span className="font-headline text-headline-md text-on-surface">
              Dellivery NDR Rescue
            </span>
          </div>
          <nav
            aria-label="Primary"
            className="flex flex-wrap items-center gap-gutter-xs sm:border-l sm:border-outline sm:pl-gutter-md"
          >
            <a
              href="/ops"
              aria-current="page"
              onClick={(e) => {
                e.preventDefault();
                navigate("/ops");
              }}
              className="px-gutter-sm py-gutter-xs rounded-sm bg-surface-tint text-primary font-label text-label-lg"
            >
              Ops Queue
            </a>
            <a
              href={selectedItem ? `/chat/${encodeURIComponent(selectedItem.awb)}` : "/chat"}
              onClick={(e) => {
                e.preventDefault();
                navigate(selectedItem ? `/chat/${encodeURIComponent(selectedItem.awb)}` : "/chat");
              }}
              className="px-gutter-sm py-gutter-xs rounded-sm text-on-surface-muted hover:text-on-surface font-label text-label-lg"
            >
              Customer Chat
            </a>
          </nav>
        </div>

        <div className="flex flex-wrap items-center gap-gutter-xs">
          <span
            className={`px-2 py-1 rounded-sm font-mono text-mono-sm border ${
              liveConnected
                ? "bg-primary-container border-primary text-on-primary-container"
                : "bg-surface-muted border-outline text-on-surface-muted"
            }`}
          >
            {liveConnected ? "● Live SSE" : "○ Polling"}
          </span>
          <button
            type="button"
            onClick={() => {
              setAuditModalOpen(true);
              fetch("/api/ops/audit-logs", { credentials: "same-origin" })
                .then((r) => (r.ok ? r.json() : { logs: [] }))
                .then((d: { logs?: Array<{ id: string; actor: string; action: string; target_id: string; created_at: string }> }) => setAuditLogs(d.logs || []))
                .catch(() => setAuditLogs([]));
            }}
            className="min-h-[38px] px-gutter-sm py-gutter-xs bg-surface hover:bg-surface-muted border border-outline-strong text-on-surface rounded font-label text-label-sm"
          >
            Audit Logs
          </button>
          <button
            type="button"
            disabled={pollBusy}
            onClick={() => void handlePollNow()}
            className="min-h-[38px] inline-flex items-center gap-1 px-gutter-sm py-gutter-xs bg-primary hover:bg-primary-hover text-on-primary rounded font-label text-label-sm disabled:opacity-50"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              sync
            </span>
            <span>{pollBusy ? "Polling…" : "Poll TMS & Sweep Reminders"}</span>
          </button>
          <button
            type="button"
            onClick={() => void openBrandSettings()}
            className="min-h-[38px] inline-flex items-center gap-1 px-gutter-sm py-gutter-xs bg-surface hover:bg-surface-muted border border-outline-strong text-on-surface rounded font-label text-label-sm"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              tune
            </span>
            <span>Brand Settings</span>
          </button>
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="min-h-[38px] px-gutter-sm py-gutter-xs bg-surface hover:bg-surface-muted border border-outline text-on-surface-muted rounded font-label text-label-sm"
          >
            Sign out
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-[1440px] w-full mx-auto px-gutter-md lg:px-gutter-lg py-gutter-lg flex flex-col gap-gutter-md">
        {pollFeedback && (
          <div
            role={pollFeedback.tone === "brick" ? "alert" : "status"}
            className={`border rounded-md px-gutter-md py-gutter-sm flex items-center justify-between gap-gutter-sm ${
              pollFeedback.tone === "brick"
                ? "bg-surface-brick border-brick text-on-surface-brick"
                : "bg-primary-container border-primary text-on-primary-container"
            }`}
          >
            <span className="font-body text-body-sm">{pollFeedback.text}</span>
            <button
              type="button"
              onClick={() => setPollFeedback(null)}
              aria-label="Dismiss"
              className="p-0.5"
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                close
              </span>
            </button>
          </div>
        )}

        {/* KPI Strip + Expandable Definitions */}
        {kpis && (
          <section aria-label="Operations metrics" className="flex flex-col gap-gutter-sm">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-gutter-sm">
              <article className="bg-surface border border-outline rounded-md p-gutter-md flex flex-col gap-1">
                <h2 className="font-label text-label-sm text-on-surface-muted uppercase tracking-wide">
                  Total NDRs
                </h2>
                <p className="font-headline text-headline-lg text-on-surface tabular-nums">
                  {kpis.total_ndrs}
                </p>
                <p className="font-body text-body-sm text-on-surface-muted">
                  {kpis.pending_write_count} pending TMS write
                </p>
              </article>

              <article className="bg-surface border border-outline rounded-md p-gutter-md flex flex-col gap-1">
                <h2 className="font-label text-label-sm text-on-surface-muted uppercase tracking-wide">
                  Contacted %
                </h2>
                <p className="font-headline text-headline-lg text-on-surface tabular-nums">
                  {kpis.contacted_pct.toFixed(1)}%
                </p>
                <p className="font-body text-body-sm text-on-surface-muted">
                  {kpis.contacted_count} of {kpis.total_ndrs} messaged
                </p>
              </article>

              <article className="bg-surface border border-outline rounded-md p-gutter-md flex flex-col gap-1">
                <h2 className="font-label text-label-sm text-on-surface-muted uppercase tracking-wide">
                  Resolved
                </h2>
                <p className="font-headline text-headline-lg text-on-surface tabular-nums">
                  {kpis.resolved_count}
                </p>
                <p className="font-body text-body-sm text-on-surface-muted">
                  {kpis.opted_out_count} opted out · {kpis.bot_paused_count} paused
                </p>
              </article>

              <article className="bg-surface border border-primary rounded-md p-gutter-md flex flex-col gap-1">
                <h2 className="font-label text-label-sm text-primary uppercase tracking-wide">
                  Rescued %
                </h2>
                <p className="font-headline text-headline-lg text-on-surface tabular-nums">
                  {kpis.rescued_pct.toFixed(1)}%
                </p>
                <p className="font-body text-body-sm text-primary">
                  Confirmed rescue — not delivered yet ({kpis.rescued_count})
                </p>
              </article>

              <article className="bg-surface border border-outline rounded-md p-gutter-md flex flex-col gap-1">
                <h2 className="font-label text-label-sm text-on-surface-muted uppercase tracking-wide">
                  RTO
                </h2>
                <p className="font-headline text-headline-lg text-on-surface tabular-nums">
                  {kpis.rto_count}
                </p>
                <p className="font-body text-body-sm text-on-surface-muted">Confirmed RTO queued</p>
              </article>

              <article className="bg-surface border border-outline rounded-md p-gutter-md flex flex-col gap-1">
                <h2 className="font-label text-label-sm text-on-surface-muted uppercase tracking-wide">
                  Escalated
                </h2>
                <p
                  className={`font-headline text-headline-lg tabular-nums ${
                    kpis.escalated_count > 0 ? "text-brick" : "text-on-surface"
                  }`}
                >
                  {kpis.escalated_count}
                </p>
                <p className="font-body text-body-sm text-on-surface-muted">Needs human review</p>
              </article>

              <article className="bg-surface border border-outline rounded-md p-gutter-md flex flex-col gap-1">
                <h2 className="font-label text-label-sm text-on-surface-muted uppercase tracking-wide">
                  Median resolution
                </h2>
                <p className="font-headline text-headline-lg text-on-surface tabular-nums">
                  {kpis.median_resolution_minutes === null
                    ? "—"
                    : `${Math.round(kpis.median_resolution_minutes)}m`}
                </p>
                <p className="font-body text-body-sm text-on-surface-muted">
                  First contact to confirmation
                </p>
              </article>

              <article className="bg-surface border border-outline rounded-md p-gutter-md flex flex-col gap-1">
                <h2 className="font-label text-label-sm text-on-surface-muted uppercase tracking-wide">
                  Cost / rescued (INR)
                </h2>
                <p className="font-headline text-headline-lg text-on-surface tabular-nums">
                  {kpis.cost_per_rescued_inr === null
                    ? "—"
                    : formatCostInr(kpis.cost_per_rescued_inr)}
                </p>
                <p className="font-body text-body-sm text-on-surface-muted">
                  Total AI: {formatCostInr(kpis.total_ai_cost_inr)}
                </p>
              </article>
            </div>

            <div className="bg-surface border border-outline rounded-md overflow-hidden">
              <button
                type="button"
                aria-expanded={showDefinitions}
                onClick={() => setShowDefinitions((v) => !v)}
                className="w-full px-gutter-md py-gutter-xs flex items-center justify-between text-left bg-surface-muted hover:bg-warm-paper font-label text-label-sm text-on-surface"
              >
                <span className="inline-flex items-center gap-1">
                  <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                    info
                  </span>
                  <span>KPI definitions (Confirmed rescue ≠ delivered)</span>
                </span>
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  {showDefinitions ? "expand_less" : "expand_more"}
                </span>
              </button>
              {showDefinitions && (
                <dl className="p-gutter-md grid grid-cols-1 md:grid-cols-2 gap-gutter-sm border-t border-outline">
                  {Object.entries(kpis.definitions || {}).map(([key, def]) => (
                    <div key={key} className="flex flex-col gap-0.5">
                      <dt className="font-mono text-mono-sm text-on-surface">{key}</dt>
                      <dd className="font-body text-body-sm text-on-surface-muted">{def}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
            {analytics && (
              <div className="bg-surface border border-outline rounded-md px-gutter-md py-gutter-xs flex flex-wrap items-center justify-between gap-gutter-sm font-body text-body-sm text-on-surface-muted">
                <span>
                  Response rate: <strong className="text-on-surface">{analytics.response_rate_pct}%</strong> · AI: <strong className="text-on-surface">{analytics.ai_handled_count}</strong> · Human: <strong className="text-on-surface">{analytics.human_handled_count}</strong>
                </span>
                <span>
                  Estimated RTO savings: <strong className="text-primary">₹{analytics.estimated_rto_savings_min_inr}–₹{analytics.estimated_rto_savings_max_inr}</strong> (estimated only — not verified actual savings)
                </span>
              </div>
            )}
          </section>
        )}

        {/* Main Workspace: Queue Table (left) + Side Preview Panel (right) */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-gutter-md items-start">
          <section className="lg:col-span-8 bg-surface border border-outline rounded-md overflow-hidden">
            {/* Filter Bar */}
            <div className="p-gutter-md border-b border-outline flex flex-wrap items-center gap-gutter-sm">
              <div className="relative flex-1 min-w-[200px]">
                <span
                  className="material-symbols-outlined text-[18px] text-on-surface-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                >
                  search
                </span>
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search AWB or brand…"
                  aria-label="Search by AWB or brand"
                  className="w-full pl-9 pr-3 py-gutter-xs min-h-10 bg-surface text-on-surface border border-outline-strong rounded font-mono text-mono-sm"
                />
              </div>

              <select
                aria-label="Filter by status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="min-h-10 px-gutter-sm bg-surface text-on-surface border border-outline-strong rounded font-label text-label-sm"
              >
                {STATUS_OPTIONS.map((s) => (
                  <option key={s} value={s}>
                    {s === "all" ? "All statuses" : getShipmentStatusMeta(s as OpsQueueItem["status"]).label}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by reason code"
                value={reasonFilter}
                onChange={(e) => setReasonFilter(e.target.value)}
                className="min-h-10 px-gutter-sm bg-surface text-on-surface border border-outline-strong rounded font-label text-label-sm"
              >
                {REASON_OPTIONS.map((r) => (
                  <option key={r} value={r}>
                    {r === "all" ? "All reasons" : formatReasonCode(r)}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by language"
                value={langFilter}
                onChange={(e) => setLangFilter(e.target.value)}
                className="min-h-10 px-gutter-sm bg-surface text-on-surface border border-outline-strong rounded font-label text-label-sm"
              >
                <option value="all">All languages</option>
                {ALL_LANGS.map((l) => (
                  <option key={l} value={l}>
                    {formatLanguageLabel(l)}
                  </option>
                ))}
              </select>

              {brandNames.length > 0 && (
                <select
                  aria-label="Filter by brand"
                  value={brandFilter}
                  onChange={(e) => setBrandFilter(e.target.value)}
                  className="min-h-10 px-gutter-sm bg-surface text-on-surface border border-outline-strong rounded font-label text-label-sm"
                >
                  <option value="all">All brands</option>
                  {brandNames.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              )}

              <button
                type="button"
                aria-pressed={botPausedOnly}
                onClick={() => setBotPausedOnly((v) => !v)}
                className={`min-h-10 px-gutter-sm rounded border font-label text-label-sm inline-flex items-center gap-1 ${
                  botPausedOnly
                    ? "bg-primary-container border-primary text-on-primary-container"
                    : "bg-surface border-outline-strong text-on-surface hover:bg-warm-paper"
                }`}
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  support_agent
                </span>
                <span>Bot paused only</span>
              </button>
            </div>

            {/* Loading / Error / Empty / Table */}
            {loading && queue.length === 0 ? (
              <div className="p-gutter-lg flex flex-col gap-gutter-sm" role="status">
                <p className="font-body text-body-md text-on-surface-muted">Loading NDR queue…</p>
                <div className="h-[36px] bg-surface-muted rounded-sm" />
                <div className="h-[36px] bg-surface-muted rounded-sm" />
                <div className="h-[36px] bg-surface-muted rounded-sm" />
              </div>
            ) : errorMsg ? (
              <div className="p-gutter-lg flex flex-col items-start gap-gutter-sm" role="alert">
                <div className="flex items-center gap-gutter-xs text-brick">
                  <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
                    error
                  </span>
                  <h3 className="font-title text-title-sm text-on-surface-brick">
                    Couldn’t load the NDR queue
                  </h3>
                </div>
                <p className="font-body text-body-sm text-on-surface-muted">{errorMsg}</p>
                <button
                  type="button"
                  onClick={() => void loadData()}
                  className="px-gutter-md py-gutter-xs bg-brick text-on-brick rounded font-label text-label-sm"
                >
                  Retry
                </button>
              </div>
            ) : queue.length === 0 ? (
              <div className="p-gutter-xl text-center flex flex-col items-center gap-gutter-xs">
                <span className="material-symbols-outlined text-[28px] text-on-surface-muted" aria-hidden="true">
                  inbox
                </span>
                <h3 className="font-title text-title-sm text-on-surface">No matching NDR cases</h3>
                <p className="font-body text-body-sm text-on-surface-muted">
                  Try clearing a filter or click “Poll TMS &amp; Sweep Reminders” above.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-surface-muted border-b border-outline">
                      <th scope="col" className="px-gutter-md py-gutter-sm font-label text-label-sm text-on-surface-muted uppercase tracking-wide">
                        AWB / Brand
                      </th>
                      <th scope="col" className="px-gutter-md py-gutter-sm font-label text-label-sm text-on-surface-muted uppercase tracking-wide">
                        Reason
                      </th>
                      <th scope="col" className="px-gutter-md py-gutter-sm font-label text-label-sm text-on-surface-muted uppercase tracking-wide">
                        Activity
                      </th>
                      <th scope="col" className="px-gutter-md py-gutter-sm font-label text-label-sm text-on-surface-muted uppercase tracking-wide">
                        Status
                      </th>
                      <th scope="col" className="px-gutter-md py-gutter-sm font-label text-label-sm text-on-surface-muted uppercase tracking-wide">
                        Lang / Owner
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-outline">
                    {queue.map((row) => {
                      const statusMeta = getShipmentStatusMeta(row.status);
                      const isSelected = row.conversation_id === selectedItem?.conversation_id;
                      const writeFailed =
                        row.pending_write_status === "needs_retry" ||
                        row.pending_write_status === "failed_permanent";
                      return (
                        <tr
                          key={row.conversation_id}
                          tabIndex={0}
                          aria-selected={isSelected}
                          onClick={() => {
                            setSelectedId(row.conversation_id);
                            if (window.innerWidth < 1024) {
                              navigate(`/ops/cases/${encodeURIComponent(row.conversation_id)}`);
                            }
                          }}
                          onDoubleClick={() =>
                            navigate(`/ops/cases/${encodeURIComponent(row.conversation_id)}`)
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              navigate(`/ops/cases/${encodeURIComponent(row.conversation_id)}`);
                            }
                          }}
                          className={`cursor-pointer ${
                            isSelected ? "bg-surface-tint" : "bg-surface hover:bg-warm-paper"
                          }`}
                        >
                          <td className="px-gutter-md py-gutter-sm">
                            <a
                              href={`/ops/cases/${encodeURIComponent(row.conversation_id)}`}
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                navigate(`/ops/cases/${encodeURIComponent(row.conversation_id)}`);
                              }}
                              className="font-mono text-mono-sm text-primary underline underline-offset-2 tabular-nums block"
                            >
                              {row.awb}
                            </a>
                            <span className="font-body text-body-sm text-on-surface-muted block">
                              {row.brand} · {row.city}
                            </span>
                          </td>
                          <td className="px-gutter-md py-gutter-sm font-body text-body-sm text-on-surface">
                            {formatReasonCode(row.reason_code)}
                          </td>
                          <td className="px-gutter-md py-gutter-sm font-mono text-mono-sm text-on-surface-muted tabular-nums whitespace-nowrap">
                            {formatRelativeTime(row.last_message_at)}
                          </td>
                          <td className="px-gutter-md py-gutter-sm">
                            <div className="flex flex-col items-start gap-1">
                              <StatusBadge
                                label={statusMeta.label}
                                tone={statusMeta.tone}
                                icon={statusMeta.icon}
                              />
                              {writeFailed && (
                                <StatusBadge label="TMS retry needed" tone="brick" icon="error" />
                              )}
                            </div>
                          </td>
                          <td className="px-gutter-md py-gutter-sm">
                            <span
                              className={`font-label text-label-sm block ${
                                row.bot_paused ? "text-primary" : "text-on-surface"
                              }`}
                            >
                              {row.bot_paused ? "Human · Paused" : `Bot · ${formatLanguageLabel(row.effective_language)}`}
                            </span>
                            <span className="font-mono text-mono-sm text-on-surface-muted tabular-nums">
                              {formatCostInr(row.ai_cost_inr)}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Desktop Case Preview Panel */}
          <aside
            className="hidden lg:flex lg:col-span-4 bg-surface border border-outline rounded-md flex-col overflow-hidden"
            aria-label="Selected case summary"
          >
            {!selectedItem ? (
              <div className="p-gutter-lg text-center font-body text-body-sm text-on-surface-muted">
                Select a case from the queue to inspect.
              </div>
            ) : (
              <div key={selectedItem.conversation_id} className="animate-panel-reveal flex flex-col">
                <header className="px-gutter-md py-gutter-sm bg-surface-muted border-b border-outline flex items-center justify-between gap-gutter-sm">
                  <span className="font-mono text-mono-md text-on-surface tabular-nums">
                    {selectedItem.awb}
                  </span>
                  <StatusBadge
                    label={getShipmentStatusMeta(selectedItem.status).label}
                    tone={getShipmentStatusMeta(selectedItem.status).tone}
                    icon={getShipmentStatusMeta(selectedItem.status).icon}
                  />
                </header>
                <div className="p-gutter-md flex flex-col gap-gutter-md">
                  <div className="flex flex-col gap-gutter-xs">
                    <p className="font-title text-title-sm text-on-surface">
                      {selectedItem.brand} · {formatReasonCode(selectedItem.reason_code)}
                    </p>
                    <p className="font-body text-body-sm text-on-surface-muted">
                      {selectedItem.city} · {selectedItem.courier_remark || "—"}
                    </p>
                    <p className="font-mono text-mono-sm text-on-surface-muted">
                      Lang: {formatLanguageLabel(selectedItem.effective_language)} · AI cost:{" "}
                      {formatCostInr(selectedItem.ai_cost_inr)}
                    </p>
                  </div>

                  {selectedItem.bot_paused && (
                    <div className="px-gutter-sm py-gutter-xs bg-primary-container text-on-primary-container border border-primary rounded-sm flex items-center gap-gutter-xs">
                      <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                        support_agent
                      </span>
                      <span className="font-label text-label-sm">
                        BOT PAUSED · Human handling
                      </span>
                    </div>
                  )}

                  {selectedItem.opted_out && (
                    <div className="px-gutter-sm py-gutter-xs bg-surface-muted border border-outline-strong rounded-sm flex items-center gap-gutter-xs">
                      <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                        notifications_off
                      </span>
                      <span className="font-label text-label-sm">Opted out (STOP)</span>
                    </div>
                  )}

                  <div className="bg-warm-paper border border-outline rounded p-gutter-sm">
                    <span className="font-label text-label-sm text-on-surface-muted block mb-1">
                      Last message
                    </span>
                    <p className="font-body text-body-sm text-on-surface">
                      {selectedItem.last_message_preview || "—"}
                    </p>
                  </div>

                  <div className="flex flex-col gap-gutter-xs pt-gutter-xs border-t border-outline">
                    <button
                      type="button"
                      disabled={takeoverBusy}
                      onClick={() => void handleQuickTakeover(selectedItem)}
                      className={`w-full min-h-[40px] inline-flex items-center justify-center gap-gutter-xs px-gutter-md py-gutter-xs rounded font-label text-label-lg disabled:opacity-50 ${
                        selectedItem.bot_paused
                          ? "bg-surface hover:bg-surface-muted border border-primary text-primary"
                          : "bg-primary hover:bg-primary-hover text-on-primary"
                      }`}
                    >
                      <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                        support_agent
                      </span>
                      <span>
                        {selectedItem.bot_paused ? "Resume bot" : "Take over / Pause bot"}
                      </span>
                    </button>
                    <a
                      href={`/ops/cases/${encodeURIComponent(selectedItem.conversation_id)}`}
                      onClick={(e) => {
                        e.preventDefault();
                        navigate(`/ops/cases/${encodeURIComponent(selectedItem.conversation_id)}`);
                      }}
                      className="w-full min-h-[40px] inline-flex items-center justify-center px-gutter-md py-gutter-xs bg-surface hover:bg-surface-muted text-on-surface border border-outline-strong rounded font-label text-label-lg"
                    >
                      Open full case detail
                    </a>
                    <a
                      href={`/chat/${encodeURIComponent(selectedItem.awb)}`}
                      onClick={(e) => {
                        e.preventDefault();
                        navigate(`/chat/${encodeURIComponent(selectedItem.awb)}`);
                      }}
                      className="w-full min-h-[36px] inline-flex items-center justify-center px-gutter-md py-gutter-xs text-primary font-label text-label-sm underline underline-offset-2"
                    >
                      Open customer chat ({selectedItem.awb})
                    </a>
                  </div>
                </div>
              </div>
            )}
          </aside>
        </div>
      </main>

      {/* Brand Settings Modal */}
      {brandModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-on-surface/40 flex items-center justify-center p-gutter-md"
          role="dialog"
          aria-modal="true"
          aria-label="Brand settings"
          onClick={() => setBrandModalOpen(false)}
        >
          <div
            className="w-full max-w-lg max-h-[90vh] bg-surface border border-outline rounded-md flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="px-gutter-md py-gutter-sm bg-surface-muted border-b border-outline flex items-center justify-between">
              <h2 className="font-headline text-headline-md text-on-surface">Brand Settings</h2>
              <button
                type="button"
                onClick={() => setBrandModalOpen(false)}
                aria-label="Close"
                className="p-1 text-on-surface-muted hover:text-on-surface"
              >
                <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
                  close
                </span>
              </button>
            </header>

            <div className="p-gutter-md overflow-y-auto flex flex-col gap-gutter-md">
              {brandFeedback && (
                <div
                  role={brandFeedback.tone === "brick" ? "alert" : "status"}
                  className={`border rounded p-gutter-sm font-body text-body-sm ${
                    brandFeedback.tone === "brick"
                      ? "bg-surface-brick border-brick text-on-surface-brick"
                      : "bg-primary-container border-primary text-on-primary-container"
                  }`}
                >
                  {brandFeedback.text}
                </div>
              )}

              {brands.length === 0 ? (
                <p className="font-body text-body-sm text-on-surface-muted">
                  No brand configurations available yet.
                </p>
              ) : (
                <>
                  <label className="flex flex-col gap-gutter-xs">
                    <span className="font-label text-label-sm text-on-surface-muted">Brand</span>
                    <select
                      value={editingBrand?.brand || ""}
                      onChange={(e) => {
                        const found = brands.find((b) => b.brand === e.target.value) || null;
                        setEditingBrand(found ? { ...found } : null);
                        setBrandFeedback(null);
                      }}
                      className="min-h-10 px-gutter-sm bg-surface border border-outline-strong rounded font-label text-label-sm"
                    >
                      {brands.map((b) => (
                        <option key={b.brand} value={b.brand}>
                          {b.brand}
                        </option>
                      ))}
                    </select>
                  </label>

                  {editingBrand && (
                    <form onSubmit={(e) => void handleSaveBrand(e)} className="flex flex-col gap-gutter-md">
                      <label className="flex flex-col gap-gutter-xs">
                        <span className="font-label text-label-sm text-on-surface">Tone</span>
                        <select
                          value={editingBrand.tone}
                          onChange={(e) =>
                            setEditingBrand({
                              ...editingBrand,
                              tone: e.target.value as BrandSettings["tone"],
                            })
                          }
                          className="min-h-10 px-gutter-sm bg-surface border border-outline-strong rounded font-label text-label-sm"
                        >
                          <option value="warm">Warm</option>
                          <option value="concise">Concise</option>
                          <option value="formal">Formal</option>
                        </select>
                      </label>

                      <fieldset className="flex flex-col gap-gutter-xs">
                        <legend className="font-label text-label-sm text-on-surface">
                          Allowed languages
                        </legend>
                        <div className="flex flex-wrap gap-gutter-sm pt-1">
                          {ALL_LANGS.map((lang) => {
                            const checked = editingBrand.allowed_languages.includes(lang);
                            return (
                              <label key={lang} className="inline-flex items-center gap-1.5 font-body text-body-sm">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => {
                                    const next = checked
                                      ? editingBrand.allowed_languages.filter((l) => l !== lang)
                                      : [...editingBrand.allowed_languages, lang];
                                    setEditingBrand({ ...editingBrand, allowed_languages: next });
                                  }}
                                />
                                <span>{formatLanguageLabel(lang)}</span>
                              </label>
                            );
                          })}
                        </div>
                      </fieldset>

                      <fieldset className="flex flex-col gap-gutter-xs">
                        <legend className="font-label text-label-sm text-on-surface">
                          Allowed actions
                        </legend>
                        <div className="flex flex-wrap gap-gutter-sm pt-1">
                          {ALL_ACTIONS.map((action) => {
                            const checked = editingBrand.allowed_actions.includes(action);
                            return (
                              <label key={action} className="inline-flex items-center gap-1.5 font-body text-body-sm">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => {
                                    const next = checked
                                      ? editingBrand.allowed_actions.filter((a) => a !== action)
                                      : [...editingBrand.allowed_actions, action];
                                    setEditingBrand({ ...editingBrand, allowed_actions: next });
                                  }}
                                />
                                <span>{action}</span>
                              </label>
                            );
                          })}
                        </div>
                      </fieldset>

                      <div className="grid grid-cols-2 gap-gutter-sm">
                        <label className="flex flex-col gap-gutter-xs">
                          <span className="font-label text-label-sm text-on-surface">
                            Max AI cost (INR)
                          </span>
                          <input
                            type="number"
                            step="0.5"
                            min="0"
                            value={editingBrand.max_ai_cost_inr}
                            onChange={(e) =>
                              setEditingBrand({
                                ...editingBrand,
                                max_ai_cost_inr: Number(e.target.value),
                              })
                            }
                            className="min-h-10 px-gutter-sm bg-surface border border-outline-strong rounded font-mono text-mono-sm"
                          />
                        </label>
                        <label className="flex flex-col gap-gutter-xs">
                          <span className="font-label text-label-sm text-on-surface">
                            Reminder delay (min)
                          </span>
                          <input
                            type="number"
                            step="5"
                            min="5"
                            value={editingBrand.reminder_delay_minutes}
                            onChange={(e) =>
                              setEditingBrand({
                                ...editingBrand,
                                reminder_delay_minutes: Number(e.target.value),
                              })
                            }
                            className="min-h-10 px-gutter-sm bg-surface border border-outline-strong rounded font-mono text-mono-sm"
                          />
                        </label>
                      </div>

                      <div className="flex justify-end gap-gutter-xs pt-gutter-xs border-t border-outline">
                        <button
                          type="button"
                          onClick={() => setBrandModalOpen(false)}
                          className="min-h-10 px-gutter-md bg-surface border border-outline-strong rounded font-label text-label-sm"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={brandSaveBusy}
                          className="min-h-10 px-gutter-md bg-primary hover:bg-primary-hover text-on-primary rounded font-label text-label-sm disabled:opacity-50"
                        >
                          {brandSaveBusy ? "Saving…" : "Save brand settings"}
                        </button>
                      </div>
                    </form>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
      {/* Audit Logs Modal */}
      {auditModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-on-surface/40 flex items-center justify-center p-gutter-md"
          role="dialog"
          aria-modal="true"
          aria-label="Audit Logs"
          onClick={() => setAuditModalOpen(false)}
        >
          <div
            className="w-full max-w-2xl max-h-[85vh] bg-surface border border-outline rounded-md flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="px-gutter-md py-gutter-sm bg-surface-muted border-b border-outline flex items-center justify-between">
              <h2 className="font-headline text-headline-md text-on-surface">Security &amp; Ops Audit Logs</h2>
              <button type="button" onClick={() => setAuditModalOpen(false)} aria-label="Close" className="p-1">
                <span className="material-symbols-outlined text-[20px]" aria-hidden="true">close</span>
              </button>
            </header>
            <div className="p-gutter-md overflow-y-auto divide-y divide-outline">
              {auditLogs.length === 0 ? (
                <p className="font-body text-body-sm text-on-surface-muted">No audit events recorded yet.</p>
              ) : (
                auditLogs.map((l) => (
                  <div key={l.id} className="py-2 flex items-center justify-between gap-gutter-sm font-mono text-mono-sm">
                    <span><strong>{l.action}</strong> ({l.actor}) → {l.target_id}</span>
                    <span className="text-on-surface-muted shrink-0">{new Date(l.created_at).toLocaleString()}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
