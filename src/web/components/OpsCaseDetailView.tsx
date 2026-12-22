import React, { useCallback, useEffect, useRef, useState } from "react";
import type {
  DeliverySlot,
  OpsCaseDetailView,
  PincodeCheckResult,
  TimelineEventType,
  TmsActionType,
} from "@shared/contracts";
import {
  ApiError,
  checkPincode,
  fetchOpsCaseDetail,
  sendOpsReply,
  submitOpsCorrectAction,
  toggleOpsTakeover,
} from "../api";
import {
  formatCostInr,
  formatInr,
  formatIstDateTime,
  formatIstTime,
  formatLanguageLabel,
  formatReasonCode,
  getShipmentStatusMeta,
  getWriteStatusMeta,
  summarizePayload,
} from "../format";
import { navigate } from "../router";
import { StatusBadge } from "./StatusBadge";

interface OpsCaseDetailViewProps {
  caseId: string;
}

function getTimelineDotColor(type: TimelineEventType): string {
  switch (type) {
    case "write_confirmed":
    case "takeover_started":
      return "bg-primary";
    case "write_failed":
    case "escalated":
    case "opt_out":
      return "bg-brick";
    default:
      return "bg-outline-strong";
  }
}

export function OpsCaseDetailView({ caseId }: OpsCaseDetailViewProps) {
  const [detail, setDetail] = useState<OpsCaseDetailView | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "olive" | "brick"; text: string } | null>(null);

  // Ops Reply composer
  const [replyText, setReplyText] = useState("");

  // Correct Action panel
  const [correctActionType, setCorrectActionType] = useState<Exclude<TmsActionType, "opt_out">>("reattempt");
  const [corrDate, setCorrDate] = useState("");
  const [corrSlot, setCorrSlot] = useState<DeliverySlot>("afternoon");
  const [corrLine1, setCorrLine1] = useState("");
  const [corrLandmark, setCorrLandmark] = useState("");
  const [corrCity, setCorrCity] = useState("");
  const [corrPin, setCorrPin] = useState("");
  const [corrRtoReason, setCorrRtoReason] = useState("Customer refused after ops verification");
  const [corrNote, setCorrNote] = useState("");
  const [liveConnected, setLiveConnected] = useState(false);
  const [pinCheckBusy, setPinCheckBusy] = useState(false);
  const [pinCheckRes, setPinCheckRes] = useState<PincodeCheckResult | null>(null);
  const activeReqIdRef = useRef<number>(0);

  // Silent background refresh for live SSE/fallback updates (preserves operator draft text & scroll)
  const refreshDetailSilent = useCallback(async () => {
    const reqId = activeReqIdRef.current;
    try {
      const data = await fetchOpsCaseDetail(caseId);
      if (reqId !== activeReqIdRef.current) return;
      setDetail(data);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        navigate("/ops", true);
      }
    }
  }, [caseId]);

  const loadDetail = useCallback(async () => {
    const reqId = ++activeReqIdRef.current;
    // Clear previous case immediately so rapid switches or 404s never show another shipment
    setDetail((prev) => (prev?.conversation.id === caseId ? prev : null));
    setLoading(true);
    setErrorMsg(null);
    try {
      const data = await fetchOpsCaseDetail(caseId);
      if (reqId !== activeReqIdRef.current) return;
      setDetail(data);
      const s = data.conversation.shipment;
      setCorrDate(
        s.scheduled_date ||
          data.conversation.available_dates[0]?.date ||
          ""
      );
      setCorrSlot(s.scheduled_slot || "afternoon");
      setCorrLine1(s.address_line1 || "");
      setCorrLandmark(s.address_landmark || "");
      setCorrCity(s.address_city || "");
      setCorrPin(s.address_pincode || "");
    } catch (err) {
      if (reqId !== activeReqIdRef.current) return;
      setDetail(null);
      if (err instanceof ApiError && err.status === 401) {
        navigate("/ops", true);
        return;
      }
      setErrorMsg(err instanceof Error ? err.message : "Failed to load case detail.");
    } finally {
      if (reqId === activeReqIdRef.current) {
        setLoading(false);
      }
    }
  }, [caseId]);

  useEffect(() => {
    void loadDetail();
    return () => {
      activeReqIdRef.current += 1;
    };
  }, [loadDetail]);

  // Real-time SSE updates scoped to this case (with 4s fallback poll when SSE is disconnected)
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    let sseOpen = false;
    const es = new EventSource("/api/ops/stream");
    es.onopen = () => {
      sseOpen = true;
      setLiveConnected(true);
    };
    es.onerror = () => {
      sseOpen = false;
      setLiveConnected(false);
    };
    es.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data) as { type?: string; conversationId?: string };
        if (
          data.type &&
          data.type !== "heartbeat" &&
          data.type !== "connected" &&
          (!data.conversationId || data.conversationId === caseId)
        ) {
          void refreshDetailSilent();
        }
      } catch {
        // ignore malformed frames
      }
    };
    const fallback = window.setInterval(() => {
      if (!sseOpen) {
        void refreshDetailSilent();
      }
    }, 4000);
    return () => {
      es.close();
      window.clearInterval(fallback);
      setLiveConnected(false);
    };
  }, [caseId, refreshDetailSilent]);

  const handleToggleTakeover = async () => {
    if (!detail || actionBusy) return;
    const targetCaseId = caseId;
    const reqId = activeReqIdRef.current;
    const nextPaused = !detail.conversation.bot_paused;
    setActionBusy(true);
    setFeedback(null);
    try {
      await toggleOpsTakeover(targetCaseId, nextPaused);
      if (reqId !== activeReqIdRef.current) return;
      await loadDetail();
      if (reqId !== activeReqIdRef.current - 1) return;
      setFeedback({
        tone: "olive",
        text: nextPaused
          ? "Bot paused. You now have control of this case."
          : "Bot resumed for automated follow-ups.",
      });
    } catch (err) {
      if (reqId !== activeReqIdRef.current) return;
      setFeedback({
        tone: "brick",
        text: err instanceof Error ? err.message : "Could not toggle takeover state.",
      });
    } finally {
      setActionBusy(false);
    }
  };

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || actionBusy) return;
    const clean = replyText.trim();
    if (!clean) return;
    const targetCaseId = caseId;
    const reqId = activeReqIdRef.current;
    setActionBusy(true);
    setFeedback(null);
    try {
      await sendOpsReply(targetCaseId, clean);
      if (reqId !== activeReqIdRef.current) return;
      setReplyText("");
      await loadDetail();
      if (reqId !== activeReqIdRef.current - 1) return;
      setFeedback({ tone: "olive", text: "Operator reply sent." });
    } catch (err) {
      if (reqId !== activeReqIdRef.current) return;
      setFeedback({
        tone: "brick",
        text: err instanceof Error ? err.message : "Failed to send operator reply.",
      });
    } finally {
      setActionBusy(false);
    }
  };

  const handlePrefillRetryIntoCorrectAction = () => {
    if (!detail) return;
    const retryWrite = [...detail.writes]
      .reverse()
      .find((w) => w.status === "needs_retry" || w.status === "failed_permanent" || w.status === "pending");
    if (!retryWrite || retryWrite.action_type === "opt_out") return;
    setCorrectActionType(retryWrite.action_type);
    const p = retryWrite.payload || {};
    if (retryWrite.action_type === "reattempt") {
      if (typeof p.date === "string") setCorrDate(p.date);
      if (typeof p.slot === "string") setCorrSlot(p.slot as DeliverySlot);
    } else if (retryWrite.action_type === "address") {
      if (typeof p.line1 === "string") setCorrLine1(p.line1);
      if (typeof p.landmark === "string") setCorrLandmark(p.landmark);
      if (typeof p.city === "string") setCorrCity(p.city);
      if (typeof p.pincode === "string") setCorrPin(p.pincode);
    } else if (retryWrite.action_type === "rto" && typeof p.reason === "string") {
      setCorrRtoReason(p.reason);
    }
    setCorrNote(`Re-submit after ${retryWrite.status} (key: ${retryWrite.idempotency_key})`);
    document.getElementById("correct-action-section")?.scrollIntoView({ behavior: "smooth" });
  };

  const handleCheckCorrPin = async () => {
    const clean = corrPin.trim();
    setPinCheckBusy(true);
    setFeedback(null);
    try {
      const res = await checkPincode(clean);
      setPinCheckRes(res);
      if (res.city && !corrCity.trim()) setCorrCity(res.city);
    } catch (err) {
      setFeedback({
        tone: "brick",
        text: err instanceof Error ? err.message : "PIN check failed.",
      });
    } finally {
      setPinCheckBusy(false);
    }
  };

  const handleCorrectAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || actionBusy) return;
    if (!corrNote.trim()) {
      setFeedback({ tone: "brick", text: "An audit note is required to correct an action." });
      return;
    }

    let payload: Record<string, unknown> = {};
    if (correctActionType === "reattempt") {
      if (!corrDate) {
        setFeedback({ tone: "brick", text: "Please select a valid re-attempt date." });
        return;
      }
      payload = { date: corrDate, slot: corrSlot, note: corrNote.trim() };
    } else if (correctActionType === "address") {
      if (!corrLine1.trim() || !corrCity.trim() || !/^\d{6}$/.test(corrPin.trim())) {
        setFeedback({
          tone: "brick",
          text: "Provide address line 1, city, and a valid 6-digit PIN code.",
        });
        return;
      }
      payload = {
        line1: corrLine1.trim(),
        landmark: corrLandmark.trim(),
        city: corrCity.trim(),
        pincode: corrPin.trim(),
      };
    } else if (correctActionType === "payment_mode") {
      payload = { mode: "prepaid" };
    } else if (correctActionType === "rto") {
      payload = { reason: corrRtoReason.trim() || "Ops verified RTO" };
    }

    const targetCaseId = caseId;
    const reqId = activeReqIdRef.current;
    setActionBusy(true);
    setFeedback(null);
    try {
      const res = await submitOpsCorrectAction(targetCaseId, {
        action_type: correctActionType,
        payload,
        note: corrNote.trim(),
      });
      if (reqId !== activeReqIdRef.current) return;
      setDetail({
        conversation: res.conversation,
        timeline: res.timeline,
        writes: res.writes,
      });
      if (res.ok) {
        setCorrNote("");
        setFeedback({
          tone: "olive",
          text: `Correction confirmed in TMS (${correctActionType}).`,
        });
      } else {
        setFeedback({
          tone: "brick",
          text: `TMS write status: ${res.status}${res.error ? ` — ${res.error}` : ""}`,
        });
      }
    } catch (err) {
      setFeedback({
        tone: "brick",
        text: err instanceof Error ? err.message : "Correction failed.",
      });
    } finally {
      setActionBusy(false);
    }
  };

  if (loading && !detail) {
    return (
      <div className="min-h-screen bg-warm-paper flex items-center justify-center p-gutter-md">
        <div className="bg-surface border border-outline rounded-md px-gutter-lg py-gutter-md flex items-center gap-gutter-sm">
          <span className="material-symbols-outlined text-[20px] text-on-surface-muted animate-spin" aria-hidden="true">
            progress_activity
          </span>
          <span className="font-body text-body-md text-on-surface-muted">Loading case detail…</span>
        </div>
      </div>
    );
  }

  if (errorMsg || !detail) {
    return (
      <div className="min-h-screen bg-warm-paper p-gutter-lg flex flex-col items-center justify-center gap-gutter-md">
        <div className="max-w-md w-full bg-surface border border-brick rounded-md p-gutter-lg flex flex-col gap-gutter-sm">
          <h1 className="font-headline text-headline-md text-on-surface-brick">
            Couldn’t load case
          </h1>
          <p className="font-body text-body-sm text-on-surface-muted">{errorMsg || "Not found"}</p>
          <div className="flex gap-gutter-sm pt-2">
            <button
              type="button"
              onClick={() => navigate("/ops")}
              className="px-gutter-md py-gutter-xs bg-surface border border-outline-strong rounded font-label text-label-sm"
            >
              Back to Ops Queue
            </button>
            <button
              type="button"
              onClick={() => void loadDetail()}
              className="px-gutter-md py-gutter-xs bg-brick text-on-brick rounded font-label text-label-sm"
            >
              Retry
            </button>
          </div>
        </div>
      </div>
    );
  }

  const { conversation, timeline, writes } = detail;
  const shipment = conversation.shipment;
  const statusMeta = getShipmentStatusMeta(shipment.status);
  const hasRetryableWrite = writes.some(
    (w) => w.status === "needs_retry" || w.status === "pending" || w.status === "failed_permanent"
  );
  const latestWrite = writes[writes.length - 1] || null;
  const isCod = shipment.payment_mode?.toLowerCase() === "cod" && shipment.cod_amount > 0;

  return (
    <div className="min-h-screen bg-warm-paper text-on-surface flex flex-col">
      {/* Ops Shell Header (matches OpsCaseDetail.html) */}
      <header className="bg-surface border-b border-outline px-gutter-md lg:px-gutter-lg py-gutter-sm flex flex-wrap items-center justify-between gap-gutter-md">
        <div className="flex flex-wrap items-center gap-gutter-md min-w-0">
          <a
            href="/ops"
            onClick={(e) => {
              e.preventDefault();
              navigate("/ops");
            }}
            className="inline-flex items-center gap-gutter-xs font-label text-label-lg text-on-surface hover:text-primary"
          >
            <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
              arrow_back
            </span>
            <span>Back to Ops Queue</span>
          </a>
          <div className="flex items-center gap-gutter-sm border-l border-outline pl-gutter-md">
            <span className="material-symbols-outlined text-[18px] text-on-surface" aria-hidden="true">
              package_2
            </span>
            <span className="font-mono text-mono-md text-on-surface tabular-nums">
              {shipment.awb}
            </span>
            <span className="font-body text-body-sm text-on-surface-muted hidden sm:inline">
              · {shipment.brand} · {isCod ? `COD ${formatInr(shipment.cod_amount)}` : "Prepaid"}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-gutter-sm">
          <a
            href={`/chat/${encodeURIComponent(shipment.awb)}`}
            onClick={(e) => {
              e.preventDefault();
              navigate(`/chat/${encodeURIComponent(shipment.awb)}`);
            }}
            className="font-label text-label-sm text-primary underline underline-offset-2"
          >
            Open customer chat
          </a>
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => void handleToggleTakeover()}
            className={`inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs min-h-[40px] rounded font-label text-label-lg disabled:opacity-50 ${
              conversation.bot_paused
                ? "bg-surface hover:bg-surface-muted border border-primary text-primary"
                : "bg-primary hover:bg-primary-hover text-on-primary"
            }`}
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              {conversation.bot_paused ? "smart_toy" : "support_agent"}
            </span>
            <span>
              {conversation.bot_paused ? "Resume Bot" : "Take Over / Pause Bot"}
            </span>
          </button>
        </div>
      </header>

      {/* Prominent BOT PAUSED banner */}
      {conversation.bot_paused && (
        <div
          role="status"
          className="bg-primary-container text-on-primary-container border-b-2 border-primary px-gutter-md lg:px-gutter-lg py-gutter-sm flex flex-wrap items-center justify-between gap-gutter-sm"
        >
          <div className="flex items-center gap-gutter-sm">
            <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
              pause_circle
            </span>
            <span className="font-title text-title-sm">
              BOT PAUSED — Human operator is handling this case. Automated replies and reminders are suppressed.
            </span>
          </div>
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => void handleToggleTakeover()}
            className="px-gutter-sm py-1 bg-surface border border-primary text-primary rounded font-label text-label-sm disabled:opacity-50"
          >
            Resume Bot
          </button>
        </div>
      )}

      <main className="flex-1 max-w-[1440px] w-full mx-auto px-gutter-md lg:px-gutter-lg py-gutter-lg flex flex-col gap-gutter-md">
        {feedback && (
          <div
            role={feedback.tone === "brick" ? "alert" : "status"}
            className={`border rounded-md px-gutter-md py-gutter-sm flex items-center justify-between gap-gutter-sm ${
              feedback.tone === "brick"
                ? "bg-surface-brick border-brick text-on-surface-brick"
                : "bg-primary-container border-primary text-on-primary-container"
            }`}
          >
            <span className="font-body text-body-sm">{feedback.text}</span>
            <button type="button" onClick={() => setFeedback(null)} aria-label="Dismiss">
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                close
              </span>
            </button>
          </div>
        )}

        {/* Masked Contact & Shipment Strip */}
        <section className="bg-surface border border-outline rounded-md p-gutter-md flex flex-wrap items-center justify-between gap-gutter-md">
          <div className="flex flex-wrap items-start gap-gutter-lg">
            <div>
              <span className="font-label text-label-sm text-on-surface-muted block">
                Customer (masked)
              </span>
              <span className="font-mono text-mono-sm text-on-surface">
                {shipment.customer_name} · {shipment.customer_phone_masked}
              </span>
            </div>
            <div>
              <span className="font-label text-label-sm text-on-surface-muted block">
                Failure reason
              </span>
              <span className="font-body text-body-md text-on-surface">
                {formatReasonCode(shipment.reason_code)} (Attempt #{shipment.attempt_no})
              </span>
            </div>
            <div>
              <span className="font-label text-label-sm text-on-surface-muted block">
                Shipment status
              </span>
              <StatusBadge label={statusMeta.label} tone={statusMeta.tone} icon={statusMeta.icon} />
            </div>
            <div>
              <span className="font-label text-label-sm text-on-surface-muted block">
                TMS write status
              </span>
              {latestWrite ? (
                <StatusBadge
                  label={getWriteStatusMeta(latestWrite.status).label}
                  tone={getWriteStatusMeta(latestWrite.status).tone}
                  icon={getWriteStatusMeta(latestWrite.status).icon}
                />
              ) : (
                <span className="font-mono text-mono-sm text-on-surface-muted">No writes yet</span>
              )}
            </div>
            <div>
              <span className="font-label text-label-sm text-on-surface-muted block">
                Language / AI cost
              </span>
              <span className="font-mono text-mono-sm text-on-surface tabular-nums">
                {formatLanguageLabel(conversation.effective_language)} ·{" "}
                {formatCostInr(conversation.ai_cost_inr)} ({conversation.llm_calls_count} calls)
              </span>
            </div>
          </div>

          {hasRetryableWrite && (
            <div className="flex flex-wrap gap-gutter-xs">
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => {
                  setActionBusy(true);
                  setFeedback(null);
                  fetch(`/api/ops/cases/${encodeURIComponent(caseId)}/reconcile`, {
                    method: "POST",
                    credentials: "same-origin",
                  })
                    .then((r) => r.json())
                    .then((d: { result?: { confirmed_from_tms?: number; still_uncertain?: number }; conversation?: OpsCaseDetailView["conversation"]; timeline?: OpsCaseDetailView["timeline"]; writes?: OpsCaseDetailView["writes"] }) => {
                      if (d.conversation && d.timeline && d.writes) {
                        setDetail({ conversation: d.conversation, timeline: d.timeline, writes: d.writes });
                      }
                      setFeedback({
                        tone: "olive",
                        text: `Reconciled with TMS — confirmed: ${d.result?.confirmed_from_tms ?? 0}, still uncertain: ${d.result?.still_uncertain ?? 0}.`,
                      });
                    })
                    .catch(() => setFeedback({ tone: "brick", text: "Failed to reconcile with TMS." }))
                    .finally(() => setActionBusy(false));
                }}
                className="px-gutter-md py-gutter-xs min-h-10 bg-surface border border-outline-strong text-on-surface rounded font-label text-label-sm disabled:opacity-50"
              >
                Reconcile with TMS
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={handlePrefillRetryIntoCorrectAction}
                className="px-gutter-md py-gutter-xs min-h-10 bg-brick hover:bg-on-surface-brick text-on-brick rounded font-label text-label-sm disabled:opacity-50"
              >
                Load failed write to Correct Action
              </button>
            </div>
          )}
        </section>

        {/* Two-Column Workspace */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-gutter-md items-start">
          {/* Left Column: Conversation Thread + Ops Reply + Correct Action */}
          <div className="lg:col-span-7 flex flex-col gap-gutter-md">
            {/* Thread */}
            <section className="bg-surface border border-outline rounded-md flex flex-col overflow-hidden">
              <header className="px-gutter-md py-gutter-sm bg-surface-muted border-b border-outline flex items-center justify-between gap-gutter-sm">
                <h1 className="font-headline text-headline-md text-on-surface">
                  Conversation thread
                </h1>
                <span className="font-label text-label-sm text-on-surface-muted flex items-center gap-2">
                  <span
                    className={`px-1.5 py-0.5 rounded-sm font-mono text-mono-sm border ${
                      liveConnected
                        ? "bg-primary-container border-primary text-on-primary-container"
                        : "bg-surface border-outline text-on-surface-muted"
                    }`}
                  >
                    {liveConnected ? "● Live" : "○ Sync"}
                  </span>
                  <span>
                    Manual pref: {formatLanguageLabel(conversation.manual_language)} · Effective:{" "}
                    {formatLanguageLabel(conversation.effective_language)}
                  </span>
                </span>
              </header>

              <div className="p-gutter-md bg-warm-paper flex flex-col gap-gutter-md max-h-[480px] overflow-y-auto">
                {conversation.messages.length === 0 ? (
                  <p className="font-body text-body-sm text-on-surface-muted">No messages yet.</p>
                ) : (
                  conversation.messages.map((m) => {
                    const isCustomer = m.sender === "customer";
                    const isOps = m.sender === "ops";
                    const isSystem = m.sender === "system";
                    if (isSystem) {
                      return (
                        <div key={m.id} className="flex flex-col items-center gap-1">
                          <div className="bg-surface-muted border border-outline rounded px-gutter-sm py-1 text-center">
                            <p className="font-body text-body-sm text-on-surface-muted">{m.text}</p>
                          </div>
                          <span className="font-mono text-mono-sm text-on-surface-muted tabular-nums">
                            {formatIstTime(m.created_at)} IST
                          </span>
                        </div>
                      );
                    }
                    return (
                      <div
                        key={m.id}
                        className={`flex flex-col gap-1 ${isCustomer ? "items-start" : "items-end"}`}
                      >
                        <span className="font-label text-label-sm text-on-surface-muted">
                          {isCustomer ? "Customer" : isOps ? "Ops Operator" : "Bot"}
                        </span>
                        <div
                          className={`max-w-[85%] px-gutter-md py-gutter-sm rounded-md ${
                            isCustomer
                              ? "bg-surface border border-outline text-on-surface"
                              : isOps
                                ? "bg-primary text-on-primary"
                                : "bg-surface-tint border border-primary text-on-surface"
                          }`}
                        >
                          <p className="font-body text-body-md whitespace-pre-wrap">{m.text}</p>
                        </div>
                        <span className="font-mono text-mono-sm text-on-surface-muted tabular-nums">
                          {formatIstTime(m.created_at)} IST
                        </span>
                      </div>
                    );
                  })
                )}
              </div>

              <footer className="p-gutter-md bg-surface border-t border-outline">
                <form onSubmit={(e) => void handleSendReply(e)} className="flex items-center gap-gutter-sm">
                  <label htmlFor="ops-reply-input" className="sr-only">
                    Send operator message
                  </label>
                  <input
                    id="ops-reply-input"
                    type="text"
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                    disabled={!conversation.bot_paused || conversation.opted_out || actionBusy}
                    placeholder={
                      conversation.opted_out
                        ? "Customer opted out (STOP) — replies blocked"
                        : conversation.bot_paused
                          ? "Write a message as Ops Operator…"
                          : "Click 'Take Over / Pause Bot' above to pause bot and reply"
                    }
                    className="flex-1 min-h-10 px-gutter-sm bg-surface text-on-surface border border-outline-strong rounded font-body text-body-md disabled:bg-surface-muted disabled:cursor-not-allowed"
                  />
                  <button
                    type="submit"
                    disabled={
                      !conversation.bot_paused ||
                      conversation.opted_out ||
                      actionBusy ||
                      replyText.trim().length === 0
                    }
                    className="px-gutter-md min-h-10 bg-primary hover:bg-primary-hover text-on-primary rounded font-label text-label-lg disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    Send
                  </button>
                </form>
              </footer>
            </section>

            {/* Correct Action Panel */}
            <section
              id="correct-action-section"
              className="bg-surface border border-outline rounded-md overflow-hidden"
            >
              <header className="px-gutter-md py-gutter-sm bg-surface-muted border-b border-outline flex items-center justify-between gap-gutter-sm">
                <h2 className="font-headline text-headline-md text-on-surface">
                  Correct Action (Audit-Logged TMS Override)
                </h2>
                <span className="font-mono text-mono-sm text-on-surface-muted">
                  Current: {shipment.scheduled_date || "—"}
                  {shipment.scheduled_slot ? ` (${shipment.scheduled_slot})` : ""}
                </span>
              </header>

              <form onSubmit={(e) => void handleCorrectAction(e)} className="p-gutter-md flex flex-col gap-gutter-md">
                <p className="font-body text-body-sm text-on-surface-muted">
                  Use this to fix a wrong reschedule, address, payment mode, or RTO decision. Every correction requires an audit note and writes through the idempotent TMS outbox.
                </p>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-sm text-on-surface">Action type</span>
                  <select
                    value={correctActionType}
                    onChange={(e) =>
                      setCorrectActionType(e.target.value as Exclude<TmsActionType, "opt_out">)
                    }
                    className="min-h-10 px-gutter-sm bg-surface border border-outline-strong rounded font-label text-label-sm"
                  >
                    <option value="reattempt">Re-attempt (date + slot)</option>
                    <option value="address">Address correction</option>
                    <option value="payment_mode">Switch to prepaid</option>
                    <option value="rto">Return to origin (RTO)</option>
                  </select>
                </label>

                {correctActionType === "reattempt" && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-sm">
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-sm text-on-surface">Date (IST)</span>
                      <input
                        type="date"
                        value={corrDate}
                        onChange={(e) => setCorrDate(e.target.value)}
                        className="min-h-10 px-gutter-sm bg-surface border border-outline-strong rounded font-mono text-mono-sm"
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-sm text-on-surface">Slot</span>
                      <select
                        value={corrSlot}
                        onChange={(e) => setCorrSlot(e.target.value as DeliverySlot)}
                        className="min-h-10 px-gutter-sm bg-surface border border-outline-strong rounded font-label text-label-sm"
                      >
                        <option value="morning">Morning (9 AM–1 PM)</option>
                        <option value="afternoon">Afternoon (1–5 PM)</option>
                        <option value="evening">Evening (5–9 PM)</option>
                      </select>
                    </label>
                  </div>
                )}

                {correctActionType === "address" && (
                  <div className="flex flex-col gap-gutter-sm">
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-sm text-on-surface">Address line 1</span>
                      <input
                        type="text"
                        value={corrLine1}
                        onChange={(e) => setCorrLine1(e.target.value)}
                        className="min-h-10 px-gutter-sm bg-surface border border-outline-strong rounded font-body text-body-sm"
                      />
                    </label>
                    <label className="flex flex-col gap-gutter-xs">
                      <span className="font-label text-label-sm text-on-surface">Landmark</span>
                      <input
                        type="text"
                        value={corrLandmark}
                        onChange={(e) => setCorrLandmark(e.target.value)}
                        className="min-h-10 px-gutter-sm bg-surface border border-outline-strong rounded font-body text-body-sm"
                      />
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-gutter-sm items-end">
                      <label className="flex flex-col gap-gutter-xs">
                        <span className="font-label text-label-sm text-on-surface">City</span>
                        <input
                          type="text"
                          value={corrCity}
                          onChange={(e) => setCorrCity(e.target.value)}
                          className="min-h-10 px-gutter-sm bg-surface border border-outline-strong rounded font-body text-body-sm"
                        />
                      </label>
                      <label className="flex flex-col gap-gutter-xs">
                        <span className="font-label text-label-sm text-on-surface">PIN code</span>
                        <input
                          type="text"
                          inputMode="numeric"
                          maxLength={6}
                          value={corrPin}
                          onChange={(e) => {
                            setCorrPin(e.target.value.replace(/\D/g, "").slice(0, 6));
                            setPinCheckRes(null);
                          }}
                          className="min-h-10 px-gutter-sm bg-surface border border-outline-strong rounded font-mono text-mono-sm"
                        />
                      </label>
                      <button
                        type="button"
                        disabled={pinCheckBusy || !corrPin}
                        onClick={() => void handleCheckCorrPin()}
                        className="min-h-10 px-gutter-sm bg-surface hover:bg-surface-muted border border-outline-strong rounded font-label text-label-sm disabled:opacity-50"
                      >
                        {pinCheckBusy ? "Checking…" : "Check PIN"}
                      </button>
                    </div>
                    {pinCheckRes && (
                      <div
                        className={`rounded border p-gutter-xs font-body text-body-sm ${
                          pinCheckRes.serviceable
                            ? "bg-primary-container border-primary text-on-primary-container"
                            : "bg-surface-brick border-brick text-on-surface-brick"
                        }`}
                      >
                        {pinCheckRes.serviceable ? "Serviceable" : "Not serviceable"} —{" "}
                        {pinCheckRes.message}
                      </div>
                    )}
                  </div>
                )}

                {correctActionType === "rto" && (
                  <label className="flex flex-col gap-gutter-xs">
                    <span className="font-label text-label-sm text-on-surface">RTO reason</span>
                    <input
                      type="text"
                      value={corrRtoReason}
                      onChange={(e) => setCorrRtoReason(e.target.value)}
                      className="min-h-10 px-gutter-sm bg-surface border border-outline-strong rounded font-body text-body-sm"
                    />
                  </label>
                )}

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-sm text-on-surface">
                    Audit note (required)
                  </span>
                  <textarea
                    rows={2}
                    required
                    value={corrNote}
                    onChange={(e) => setCorrNote(e.target.value)}
                    placeholder="Why is this action being corrected? (e.g. Customer called desk to move slot from morning to evening)"
                    className="p-gutter-sm bg-surface border border-outline-strong rounded font-body text-body-sm"
                  />
                </label>

                <button
                  type="submit"
                  disabled={actionBusy}
                  className={`self-start min-h-10 px-gutter-md rounded font-label text-label-sm disabled:opacity-50 ${
                    correctActionType === "rto"
                      ? "bg-brick hover:bg-on-surface-brick text-on-brick"
                      : "bg-primary hover:bg-primary-hover text-on-primary"
                  }`}
                >
                  Apply correction to TMS
                </button>
              </form>
            </section>
          </div>

          {/* Right Column: TMS Writes Audit + Chronological Timeline */}
          <div className="lg:col-span-5 flex flex-col gap-gutter-md">
            {/* TMS Writes Audit Panel */}
            <section className="bg-surface border border-outline rounded-md overflow-hidden">
              <header className="px-gutter-md py-gutter-sm bg-surface-muted border-b border-outline flex items-center justify-between">
                <h2 className="font-headline text-headline-md text-on-surface">
                  TMS Writes Audit
                </h2>
                <span className="font-mono text-mono-sm text-on-surface-muted">
                  {writes.length} total
                </span>
              </header>

              {writes.length === 0 ? (
                <p className="p-gutter-md font-body text-body-sm text-on-surface-muted">
                  No outbound TMS writes attempted for this case yet.
                </p>
              ) : (
                <ul className="divide-y divide-outline">
                  {writes.map((w) => {
                    const wm = getWriteStatusMeta(w.status);
                    return (
                      <li key={w.id} className="p-gutter-md flex flex-col gap-1.5">
                        <div className="flex items-center justify-between gap-gutter-sm">
                          <span className="font-title text-title-sm text-on-surface">
                            {w.action_type}
                          </span>
                          <StatusBadge label={wm.label} tone={wm.tone} icon={wm.icon} />
                        </div>
                        <p className="font-body text-body-sm text-on-surface">
                          {summarizePayload(w.payload)}
                        </p>
                        <div className="bg-warm-paper border border-outline rounded-sm px-gutter-xs py-1 flex flex-col gap-0.5 font-mono text-mono-sm text-on-surface-muted break-all">
                          <span>key: {w.idempotency_key}</span>
                          <span>
                            attempts: {w.attempts} · HTTP: {w.last_http_status ?? "—"} ·{" "}
                            {formatIstDateTime(w.updated_at)}
                          </span>
                        </div>
                        {w.last_error && (
                          <p className="font-mono text-mono-sm text-on-surface-brick bg-surface-brick border border-brick rounded-sm px-gutter-xs py-1">
                            {w.last_error}
                          </p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            {/* Chronological Event Timeline */}
            <section className="bg-surface border border-outline rounded-md overflow-hidden">
              <header className="px-gutter-md py-gutter-sm bg-surface-muted border-b border-outline flex items-center justify-between">
                <h2 className="font-headline text-headline-md text-on-surface">
                  Event timeline
                </h2>
                <span className="font-mono text-mono-sm text-on-surface-muted">
                  {timeline.length} events
                </span>
              </header>

              {timeline.length === 0 ? (
                <p className="p-gutter-md font-body text-body-sm text-on-surface-muted">
                  No timeline events recorded.
                </p>
              ) : (
                <ol className="p-gutter-md divide-y divide-outline max-h-[600px] overflow-y-auto">
                  {timeline.map((ev) => (
                    <li key={ev.id} className="py-gutter-sm flex items-start justify-between gap-gutter-sm">
                      <div className="flex items-start gap-gutter-sm min-w-0">
                        <span
                          className={`w-[8px] h-[8px] rounded-full mt-1.5 shrink-0 ${getTimelineDotColor(
                            ev.event_type
                          )}`}
                          aria-hidden="true"
                        />
                        <div className="flex flex-col gap-0.5 min-w-0">
                          <span className="font-title text-title-sm text-on-surface">
                            {ev.event_type.replace(/_/g, " ")}
                            <span className="font-mono text-mono-sm text-on-surface-muted font-normal ml-2">
                              ({ev.actor})
                            </span>
                          </span>
                          <span className="font-body text-body-sm text-on-surface-muted break-words">
                            {ev.summary}
                          </span>
                        </div>
                      </div>
                      <span className="font-mono text-mono-sm text-on-surface-muted tabular-nums shrink-0">
                        {formatIstTime(ev.created_at)}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </div>
        </div>
      </main>
    </div>
  );
}
