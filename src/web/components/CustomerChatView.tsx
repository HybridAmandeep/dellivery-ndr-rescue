import React, { useEffect, useRef, useState } from "react";
import type {
  AddressPayload,
  ConversationView,
  DeliverySlot,
  DemoCaseSummary,
  LanguagePreference,
  PincodeCheckResult,
  ReattemptPayload,
  SupportedLanguage,
} from "@shared/contracts";
import {
  ApiError,
  checkPincode,
  confirmConversationAction,
  createOrOpenConversation,
  fetchConversation,
  fetchDemoCases,
  sendCustomerMessage,
  updateConversationLanguage,
} from "../api";
import {
  formatInr,
  formatIstTime,
  formatLanguageLabel,
  getShipmentStatusMeta,
} from "../format";
import { getLocalizedReason, getUiStrings } from "../i18n";
import { navigate } from "../router";
import { StatusBadge } from "./StatusBadge";

interface CustomerChatViewProps {
  awbParam?: string;
}

type SheetMode = "none" | "reschedule-pick" | "reschedule-review" | "address";

const LANGUAGE_OPTIONS: Array<{ value: LanguagePreference; labelKey?: "langAuto"; staticLabel?: string }> = [
  { value: "auto", labelKey: "langAuto" },
  { value: "en", staticLabel: "English" },
  { value: "hinglish", staticLabel: "Hinglish" },
  { value: "hi", staticLabel: "हिंदी" },
  { value: "ta", staticLabel: "தமிழ்" },
];

const DELIVERY_SLOTS: DeliverySlot[] = ["morning", "afternoon", "evening"];

export function CustomerChatView({ awbParam }: CustomerChatViewProps) {
  const [conversation, setConversation] = useState<ConversationView | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [langBusy, setLangBusy] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [retryFn, setRetryFn] = useState<(() => Promise<void>) | null>(null);

  const [demoCases, setDemoCases] = useState<DemoCaseSummary[]>([]);
  const [demoLoading, setDemoLoading] = useState<boolean>(false);
  const [demoError, setDemoError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [manualAwb, setManualAwb] = useState<string>("");

  const [composerText, setComposerText] = useState<string>("");
  const [sheetMode, setSheetMode] = useState<SheetMode>("none");

  // Reschedule draft state (preserved across language switches)
  const [selectedDate, setSelectedDate] = useState<string>("");
  const [selectedSlot, setSelectedSlot] = useState<DeliverySlot>("afternoon");

  // Address draft state (preserved across language switches)
  const [addrLine1, setAddrLine1] = useState<string>("");
  const [addrLandmark, setAddrLandmark] = useState<string>("");
  const [addrCity, setAddrCity] = useState<string>("");
  const [addrPin, setAddrPin] = useState<string>("");
  const [addrValidationError, setAddrValidationError] = useState<string | null>(null);
  const [pinChecking, setPinChecking] = useState<boolean>(false);
  const [pinResult, setPinResult] = useState<PincodeCheckResult | null>(null);
  const [pinCheckedValue, setPinCheckedValue] = useState<string>("");

  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const prevMsgCountRef = useRef<number>(0);
  const activeReqIdRef = useRef<number>(0);
  const activeAwbRef = useRef<string | undefined>(awbParam);
  activeAwbRef.current = awbParam;

  const effectiveLang: SupportedLanguage = conversation?.effective_language || "en";
  const ui = getUiStrings(effectiveLang);

  // Sync draft defaults when a new conversation loads
  const syncDraftsFromConversation = (view: ConversationView, resetSheet = true) => {
    setConversation(view);
    const firstValidDate =
      view.available_dates.find((d) => !d.disabled)?.date || view.available_dates[0]?.date || "";
    if (resetSheet) {
      setSelectedDate(firstValidDate);
      setSelectedSlot("afternoon");
      setAddrLine1(view.shipment.address_line1 || "");
      setAddrLandmark(view.shipment.address_landmark || "");
      setAddrCity(view.shipment.address_city || "");
      setAddrPin(view.shipment.address_pincode || "");
      setPinResult(null);
      setPinCheckedValue("");
      setAddrValidationError(null);
      setSheetMode("none");
    } else if (!selectedDate && firstValidDate) {
      setSelectedDate(firstValidDate);
    }
  };

  // Load demo cases helper
  const loadDemoCases = async () => {
    setDemoLoading(true);
    setDemoError(null);
    try {
      const list = await fetchDemoCases();
      setDemoCases(list);
      return list;
    } catch (err) {
      setDemoError(err instanceof Error ? err.message : "Failed to load demo cases.");
      return [];
    } finally {
      setDemoLoading(false);
    }
  };

  // Open conversation by AWB (stale-response safe: latest selection always wins)
  const openByAwb = async (awb: string) => {
    const clean = awb.trim();
    if (!clean) return;
    const reqId = ++activeReqIdRef.current;
    // Clear previous shipment immediately so an error/404 never displays another shipment
    setConversation((prev) => (prev?.shipment.awb === clean ? prev : null));
    setSheetMode("none");
    setLoading(true);
    setErrorMsg(null);
    setRetryFn(null);
    try {
      const view = await createOrOpenConversation(clean);
      if (reqId !== activeReqIdRef.current) return;
      syncDraftsFromConversation(view, true);
      setDrawerOpen(false);
    } catch (err) {
      if (reqId !== activeReqIdRef.current) return;
      setConversation(null);
      const msg = err instanceof ApiError ? err.message : "Could not open shipment conversation.";
      setErrorMsg(msg);
      setRetryFn(() => () => openByAwb(clean));
    } finally {
      if (reqId === activeReqIdRef.current) {
        setLoading(false);
      }
    }
  };

  // Bootstrap based on route param: explicit AWB never waits for or falls back to demo cases[0]
  useEffect(() => {
    let cancelled = false;
    if (awbParam && awbParam.trim()) {
      void openByAwb(awbParam);
      return () => {
        cancelled = true;
        activeReqIdRef.current += 1;
      };
    }

    // No explicit AWB in URL -> load demo cases and open the first one cleanly
    (async () => {
      const cases = await loadDemoCases();
      if (cancelled || activeAwbRef.current) return;
      if (cases.length > 0) {
        navigate(`/chat/${encodeURIComponent(cases[0].awb)}`, true);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [awbParam]);

  // Escape closes demo cases drawer
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  // Live single-conversation sync so customer receives human replies & takeover/resume updates
  // without manually refreshing (never touches Ops endpoints or other shipments).
  useEffect(() => {
    const convId = conversation?.id;
    const optedOut = Boolean(
      conversation?.opted_out || conversation?.shipment?.status === "opted_out"
    );
    if (!convId || optedOut) return;
    const reqId = activeReqIdRef.current;
    let inFlight = false;

    const syncOnce = async () => {
      if (inFlight || busy) return;
      inFlight = true;
      try {
        const latest = await fetchConversation(convId);
        if (reqId !== activeReqIdRef.current) return;
        setConversation((prev) => {
          if (!prev || prev.id !== latest.id) return prev;
          const same =
            prev.messages.length === latest.messages.length &&
            prev.messages[prev.messages.length - 1]?.id ===
              latest.messages[latest.messages.length - 1]?.id &&
            prev.bot_paused === latest.bot_paused &&
            prev.opted_out === latest.opted_out &&
            prev.state === latest.state &&
            prev.updated_at === latest.updated_at;
          return same ? prev : latest;
        });
      } catch {
        // Silent retry on next interval so transient blips never interrupt typing
      } finally {
        inFlight = false;
      }
    };

    const timer = window.setInterval(() => {
      void syncOnce();
    }, 2000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation?.id, conversation?.opted_out, conversation?.shipment?.status, busy]);

  // Close any automated bot sheet when a human operator pauses the bot
  useEffect(() => {
    if (conversation?.bot_paused && sheetMode !== "none") {
      setSheetMode("none");
    }
  }, [conversation?.bot_paused, sheetMode]);

  // Scroll to bottom when new messages arrive
  useEffect(() => {
    const count = conversation?.messages.length || 0;
    if (count > prevMsgCountRef.current) {
      threadEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
    prevMsgCountRef.current = count;
  }, [conversation?.messages.length]);

  const handleLanguageChange = async (pref: LanguagePreference) => {
    if (!conversation || langBusy) return;
    const targetConvId = conversation.id;
    const reqId = activeReqIdRef.current;
    setLangBusy(true);
    setErrorMsg(null);
    try {
      const updated = await updateConversationLanguage(targetConvId, pref);
      if (reqId !== activeReqIdRef.current) return;
      // Preserve draft inputs & sheet state across language switches!
      syncDraftsFromConversation(updated, false);
    } catch (err) {
      if (reqId !== activeReqIdRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : "Failed to switch language.");
    } finally {
      setLangBusy(false);
    }
  };

  const handleSendText = async (text: string, structured?: Record<string, unknown>) => {
    if (!conversation || busy) return;
    const clean = text.trim();
    if (!clean) return;
    setBusy(true);
    setErrorMsg(null);
    setRetryFn(null);
    try {
      const res = await sendCustomerMessage(conversation.id, clean, structured);
      setComposerText("");
      syncDraftsFromConversation(res.conversation, false);
      // If bot proposed a pending action, close manual sheets so user clearly sees the confirmation card
      if (res.conversation.pending_action) {
        setSheetMode("none");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to send message.");
      setRetryFn(() => () => handleSendText(clean, structured));
    } finally {
      setBusy(false);
    }
  };

  const handleComposerSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void handleSendText(composerText);
  };

  const openRescheduleSheet = (prefill?: Partial<ReattemptPayload>) => {
    if (!conversation) return;
    const firstValidDate =
      conversation.available_dates.find((d) => !d.disabled)?.date ||
      conversation.available_dates[0]?.date ||
      "";
    setSelectedDate(prefill?.date || selectedDate || firstValidDate);
    setSelectedSlot((prefill?.slot as DeliverySlot) || selectedSlot || "afternoon");
    setSheetMode("reschedule-pick");
  };

  const openAddressSheet = (prefill?: Partial<AddressPayload>) => {
    if (!conversation) return;
    setAddrLine1(prefill?.line1 ?? conversation.shipment.address_line1 ?? "");
    setAddrLandmark(prefill?.landmark ?? conversation.shipment.address_landmark ?? "");
    setAddrCity(prefill?.city ?? conversation.shipment.address_city ?? "");
    const nextPin = prefill?.pincode ?? conversation.shipment.address_pincode ?? "";
    setAddrPin(nextPin);
    setAddrValidationError(null);
    if (nextPin !== pinCheckedValue) {
      setPinResult(null);
    }
    setSheetMode("address");
  };

  const handleQuickReply = (label: string, value: string) => {
    const low = value.toLowerCase();
    if (low === "open_reschedule" || low === "reschedule_sheet") {
      openRescheduleSheet();
      return;
    }
    if (low === "open_address" || low === "address_sheet") {
      openAddressSheet();
      return;
    }
    void handleSendText(value || label);
  };

  const handleCheckPin = async () => {
    const pin = addrPin.trim();
    setAddrValidationError(null);
    if (!/^\d{6}$/.test(pin)) {
      setPinResult({
        pincode: pin,
        valid_format: false,
        serviceable: false,
        message: ui.pinFormatError,
      });
      setPinCheckedValue(pin);
      return;
    }
    setPinChecking(true);
    try {
      const res = await checkPincode(pin);
      setPinResult(res);
      setPinCheckedValue(pin);
      if (res.city && !addrCity.trim()) {
        setAddrCity(res.city);
      }
    } catch (err) {
      setAddrValidationError(err instanceof Error ? err.message : "Could not check PIN code.");
    } finally {
      setPinChecking(false);
    }
  };

  const handleConfirmReschedule = async () => {
    if (!conversation || !selectedDate || busy) return;
    setBusy(true);
    setErrorMsg(null);
    setRetryFn(null);
    try {
      const payload: ReattemptPayload = { date: selectedDate, slot: selectedSlot };
      if (conversation.pending_action?.action_type === "reattempt") {
        const res = await confirmConversationAction(conversation.id, {
          decision: "confirm",
          overridePayload: payload as unknown as Record<string, unknown>,
        });
        syncDraftsFromConversation(res.conversation, false);
      } else {
        const res = await sendCustomerMessage(
          conversation.id,
          `Reschedule delivery to ${selectedDate} ${selectedSlot}`,
          { intent: "reattempt", date: selectedDate, slot: selectedSlot }
        );
        syncDraftsFromConversation(res.conversation, false);
      }
      setSheetMode("none");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not confirm re-attempt.");
      setRetryFn(() => () => handleConfirmReschedule());
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmAddress = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!conversation || busy) return;
    const line1 = addrLine1.trim();
    const landmark = addrLandmark.trim();
    const city = addrCity.trim();
    const pincode = addrPin.trim();

    if (!line1) {
      setAddrValidationError(ui.line1Required);
      return;
    }
    if (!city) {
      setAddrValidationError(ui.cityRequired);
      return;
    }
    if (!/^\d{6}$/.test(pincode)) {
      setAddrValidationError(ui.pinFormatError);
      return;
    }
    if (!pinResult || pinCheckedValue !== pincode) {
      setAddrValidationError(ui.pinCheckRequired);
      return;
    }
    if (!pinResult.valid_format || !pinResult.serviceable) {
      setAddrValidationError(ui.pinUnserviceable);
      return;
    }

    setAddrValidationError(null);
    setBusy(true);
    setErrorMsg(null);
    setRetryFn(null);
    try {
      const payload: AddressPayload = { line1, landmark, city, pincode };
      if (conversation.pending_action?.action_type === "address") {
        const res = await confirmConversationAction(conversation.id, {
          decision: "confirm",
          overridePayload: payload as unknown as Record<string, unknown>,
        });
        syncDraftsFromConversation(res.conversation, false);
      } else {
        const text = `Update address: ${line1}${landmark ? `, near ${landmark}` : ""}, ${city} ${pincode}`;
        const res = await sendCustomerMessage(conversation.id, text, {
          intent: "address",
          line1,
          landmark,
          city,
          pincode,
        });
        syncDraftsFromConversation(res.conversation, false);
      }
      setSheetMode("none");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not save address.");
      setRetryFn(() => () => handleConfirmAddress(e));
    } finally {
      setBusy(false);
    }
  };

  const handlePendingDecision = async (decision: "confirm" | "edit" | "cancel") => {
    if (!conversation || busy) return;
    const pending = conversation.pending_action;
    if (decision === "edit" && pending) {
      if (pending.action_type === "reattempt") {
        openRescheduleSheet(pending.payload as Partial<ReattemptPayload>);
        return;
      }
      if (pending.action_type === "address") {
        openAddressSheet(pending.payload as Partial<AddressPayload>);
        return;
      }
    }

    setBusy(true);
    setErrorMsg(null);
    setRetryFn(null);
    try {
      const res = await confirmConversationAction(conversation.id, {
        decision,
        overridePayload: pending?.payload as Record<string, unknown> | undefined,
      });
      syncDraftsFromConversation(res.conversation, false);
      if (decision === "cancel") {
        setSheetMode("none");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to process confirmation.");
      setRetryFn(() => () => handlePendingDecision(decision));
    } finally {
      setBusy(false);
    }
  };

  const handleRetryLastWrite = async () => {
    if (!conversation || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      // Retry via confirming the pending/failed write or refreshing conversation state
      if (conversation.pending_action) {
        const res = await confirmConversationAction(conversation.id, {
          decision: "confirm",
          overridePayload: conversation.pending_action.payload as Record<string, unknown>,
        });
        syncDraftsFromConversation(res.conversation, false);
      } else {
        const refreshed = await fetchConversation(conversation.id);
        syncDraftsFromConversation(refreshed, false);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Retry failed.");
    } finally {
      setBusy(false);
    }
  };

  const shipment = conversation?.shipment;
  const statusMeta = shipment ? getShipmentStatusMeta(shipment.status) : null;
  const isOptedOut = Boolean(conversation?.opted_out || shipment?.status === "opted_out");
  const isBotPaused = Boolean(conversation?.bot_paused);
  const isClosedPolite = Boolean(
    conversation?.state === "closed_polite" || shipment?.status === "closed_polite"
  );
  const isPendingWrite = Boolean(
    shipment?.status === "pending_write" ||
      conversation?.last_write?.status === "pending" ||
      conversation?.last_write?.status === "in_flight"
  );
  const isWriteFailed = Boolean(
    conversation?.last_write?.status === "needs_retry" ||
      conversation?.last_write?.status === "failed_permanent"
  );
  const isConfirmedRescue = Boolean(
    shipment &&
      (shipment.status === "resolved_reattempt" ||
        shipment.status === "resolved_address" ||
        shipment.status === "resolved_prepaid")
  );
  const isConfirmedRto = Boolean(shipment?.status === "resolved_rto");
  const allowedActions = conversation?.brand_settings?.allowed_actions || [
    "reattempt",
    "address",
    "payment_mode",
    "rto",
  ];
  // Keep composer open during human takeover (bot_paused only pauses automated AI/reminders/TMS writes).
  // Block typing only when no case is loaded, opted out (STOP), closed politely, or submitting.
  const composerDisabled = !conversation || isOptedOut || isClosedPolite || busy;

  const selectedDateObj = conversation?.available_dates.find((d) => d.date === selectedDate);
  const formattedAddress = shipment
    ? [shipment.address_line1, shipment.address_landmark, shipment.address_city, shipment.address_pincode]
        .filter(Boolean)
        .join(", ")
    : "";

  const isCod = shipment?.payment_mode?.toLowerCase() === "cod" && shipment.cod_amount > 0;
  const isSelectedDateValid = Boolean(
    selectedDate && conversation?.available_dates.some((d) => d.date === selectedDate && !d.disabled)
  );
  const isPendingReadyToConfirm = Boolean(
    conversation?.pending_action &&
      (() => {
        const pa = conversation.pending_action;
        const st = conversation.state;
        if (pa.action_type === "reattempt") {
          const p = pa.payload as Partial<ReattemptPayload>;
          const slotOk = p.slot === "morning" || p.slot === "afternoon" || p.slot === "evening";
          return st === "awaiting_confirmation" && Boolean(p.date) && slotOk;
        }
        if (pa.action_type === "address") {
          const p = pa.payload as Partial<AddressPayload>;
          return st === "awaiting_confirmation" && Boolean(p.line1?.trim()) && /^\d{6}$/.test(String(p.pincode || "").trim());
        }
        if (pa.action_type === "payment_mode") {
          return st === "awaiting_prepaid_confirm" || st === "awaiting_confirmation";
        }
        if (pa.action_type === "rto") {
          return st === "awaiting_rto_confirm" || st === "awaiting_no_order_confirm" || st === "awaiting_confirmation";
        }
        return false;
      })()
  );

  return (
    <div className="min-h-screen bg-warm-paper">
      <div className="max-w-md mx-auto min-h-screen bg-surface border-x border-outline flex flex-col">
        {/* Compact Shipping-Label Header */}
        <header className="bg-surface border-b border-outline sticky top-0 z-20">
          {/* Tracking strip */}
          <div className="flex items-center justify-between gap-gutter-sm px-gutter-md py-gutter-sm bg-surface-muted border-b border-outline">
            <div className="flex items-center gap-gutter-sm min-w-0">
              <span className="material-symbols-outlined text-[18px] text-on-surface shrink-0" aria-hidden="true">
                package_2
              </span>
              <span className="font-mono text-mono-md text-on-surface tabular-nums truncate">
                {shipment?.awb || awbParam || "DLV-NDR"}
              </span>
            </div>
            {shipment && statusMeta && (
              <StatusBadge
                label={ui.statusLabels[shipment.status] || statusMeta.label}
                tone={statusMeta.tone}
                icon={statusMeta.icon}
              />
            )}
          </div>

          {/* Brand, COD amount & failed-delivery context */}
          <div className="px-gutter-md py-gutter-sm flex items-start justify-between gap-gutter-sm border-b border-outline">
            <div className="flex flex-col gap-gutter-xs min-w-0">
              {shipment ? (
                <>
                  <div className="flex flex-wrap items-center gap-gutter-xs">
                    <p className="font-title text-title-sm text-on-surface">{shipment.brand}</p>
                    <span className="text-on-surface-muted">·</span>
                    <span className="font-mono text-mono-sm text-on-surface tabular-nums">
                      {isCod
                        ? `${ui.codLabel} ${formatInr(shipment.cod_amount)}`
                        : ui.prepaidLabel}
                    </span>
                    <span className="text-on-surface-muted">·</span>
                    <span className="font-mono text-mono-sm text-on-surface-muted tabular-nums">
                      {ui.attemptPrefix} #{shipment.attempt_no}
                    </span>
                  </div>
                  <p className="font-body text-body-sm text-on-surface-muted">
                    {getLocalizedReason(effectiveLang, shipment.reason_code)}
                    {shipment.courier_remark ? ` (${shipment.courier_remark})` : ""}
                  </p>
                  <p className="font-mono text-mono-sm text-on-surface-muted">
                    {shipment.customer_name} · {shipment.customer_phone_masked}
                  </p>
                </>
              ) : (
                <p className="font-title text-title-sm text-on-surface">Dellivery NDR Rescue</p>
              )}
            </div>

            <div className="flex flex-col items-end gap-gutter-xs shrink-0">
              <button
                type="button"
                onClick={() => {
                  setDrawerOpen(true);
                  void loadDemoCases();
                }}
                className="inline-flex items-center gap-1 px-gutter-sm py-1 bg-surface hover:bg-surface-muted border border-outline-strong rounded-sm font-label text-label-sm text-on-surface"
              >
                <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                  swap_horiz
                </span>
                <span>{ui.switchCase}</span>
              </button>
              <a
                href="/ops"
                onClick={(e) => {
                  e.preventDefault();
                  navigate("/ops");
                }}
                className="font-label text-label-sm text-primary underline underline-offset-2"
              >
                {ui.opsView}
              </a>
            </div>
          </div>

          {/* Language Selector: Auto / English / Hinglish / हिंदी / தமிழ் */}
          <div className="px-gutter-md py-gutter-xs bg-warm-paper flex flex-col gap-1">
            <div className="flex items-center justify-between gap-gutter-xs flex-wrap">
              <span className="font-label text-label-sm text-on-surface-muted">
                {ui.languageLabel}
              </span>
              <div className="flex flex-wrap gap-1" role="group" aria-label={ui.languageLabel}>
                {LANGUAGE_OPTIONS.map((opt) => {
                  const active = (conversation?.manual_language || "auto") === opt.value;
                  const label = opt.labelKey ? ui[opt.labelKey] : opt.staticLabel;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={!conversation || langBusy}
                      aria-pressed={active}
                      onClick={() => void handleLanguageChange(opt.value)}
                      className={`px-2 py-1 rounded-sm font-label text-label-sm border transition-colors duration-state-change ease-state-change disabled:opacity-50 ${
                        active
                          ? "border-primary bg-primary text-on-primary"
                          : "border-outline bg-surface text-on-surface hover:bg-surface-muted"
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
            {conversation && conversation.manual_language === "auto" && (
              <p className="font-mono text-mono-sm text-on-surface-muted text-right">
                {ui.langDetectedHint(formatLanguageLabel(conversation.detected_language))}
              </p>
            )}
          </div>
        </header>

        {/* Main Chat Stream */}
        <main
          className="flex-1 bg-warm-paper px-gutter-md py-gutter-md flex flex-col gap-gutter-md"
          aria-live="polite"
        >
          {/* Loading state */}
          {loading && (
            <div
              role="status"
              className="bg-surface border border-outline rounded-md p-gutter-md flex items-center gap-gutter-sm"
            >
              <span className="material-symbols-outlined text-[20px] text-on-surface-muted animate-spin" aria-hidden="true">
                progress_activity
              </span>
              <span className="font-body text-body-md text-on-surface-muted">{ui.loadingChat}</span>
            </div>
          )}

          {/* No case selected state */}
          {!loading && !conversation && !errorMsg && (
            <div className="bg-surface border border-outline rounded-md p-gutter-lg flex flex-col gap-gutter-md">
              <div className="flex flex-col gap-gutter-xs">
                <h1 className="font-headline text-headline-md text-on-surface">{ui.noCaseSelectedTitle}</h1>
                <p className="font-body text-body-md text-on-surface-muted">{ui.noCaseSelectedBody}</p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setDrawerOpen(true);
                  void loadDemoCases();
                }}
                className="w-full min-h-[44px] px-gutter-md py-gutter-sm bg-primary hover:bg-primary-hover text-on-primary rounded font-label text-label-lg"
              >
                {ui.pickDemoCase}
              </button>
            </div>
          )}

          {/* API Error Banner with Retry */}
          {errorMsg && (
            <div
              role="alert"
              className="bg-surface-brick border border-brick rounded-md p-gutter-md flex flex-col gap-gutter-sm"
            >
              <div className="flex items-start gap-gutter-sm">
                <span className="material-symbols-outlined text-[20px] text-brick shrink-0" aria-hidden="true">
                  error
                </span>
                <div className="flex flex-col gap-gutter-xs">
                  <h2 className="font-title text-title-sm text-on-surface-brick">{ui.errorLoadPrefix}</h2>
                  <p className="font-body text-body-sm text-on-surface-brick">{errorMsg}</p>
                </div>
              </div>
              {retryFn && (
                <button
                  type="button"
                  onClick={() => void retryFn()}
                  className="self-start px-gutter-md py-gutter-xs min-h-[36px] bg-brick hover:bg-on-surface-brick text-on-brick rounded font-label text-label-sm"
                >
                  {ui.retryButton}
                </button>
              )}
            </div>
          )}

          {/* Chat Bubbles */}
          {conversation &&
            conversation.messages.map((msg) => {
              const isCustomer = msg.sender === "customer";
              const isOps = msg.sender === "ops";
              const isSystem = msg.sender === "system";
              const senderLabel = isCustomer
                ? ui.senderCustomer
                : isOps
                  ? ui.senderOps
                  : isSystem
                    ? ui.senderSystem
                    : ui.senderBot;

              if (isSystem) {
                return (
                  <div key={msg.id} className="flex flex-col items-center gap-1">
                    <div className="max-w-[92%] bg-surface-muted border border-outline rounded px-gutter-sm py-gutter-xs text-center">
                      <p className="font-body text-body-sm text-on-surface-muted">{msg.text}</p>
                    </div>
                    <span className="font-mono text-mono-sm text-on-surface-muted tabular-nums">
                      {formatIstTime(msg.created_at)} IST
                    </span>
                  </div>
                );
              }

              return (
                <div
                  key={msg.id}
                  className={`flex flex-col gap-1 ${isCustomer ? "items-end" : "items-start"}`}
                >
                  <span className="font-label text-label-sm text-on-surface-muted px-1">
                    {senderLabel}
                  </span>
                  <div
                    className={`max-w-[88%] px-gutter-md py-gutter-sm rounded-md ${
                      isCustomer
                        ? "bg-primary text-on-primary rounded-br-sm"
                        : isOps
                          ? "bg-surface-tint border border-primary text-on-surface rounded-bl-sm"
                          : "bg-surface border border-outline text-on-surface rounded-bl-sm"
                    }`}
                  >
                    <p className="font-body text-body-md text-pretty whitespace-pre-wrap">
                      {msg.text}
                    </p>
                  </div>
                  <span className="font-mono text-mono-sm text-on-surface-muted tabular-nums px-1">
                    {formatIstTime(msg.created_at)} IST
                  </span>
                </div>
              );
            })}

          {/* Payment Link Card (when confirmed prepaid link exists) */}
          {shipment?.payment_link && (
            <article className="bg-surface border border-primary rounded-md p-gutter-md flex flex-col gap-gutter-sm animate-confirmation-lift">
              <div className="flex items-center gap-gutter-xs text-primary">
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  link
                </span>
                <h2 className="font-title text-title-sm">{ui.paymentLinkTitle}</h2>
              </div>
              <p className="font-body text-body-sm text-on-surface-muted">
                {ui.paymentLinkBody} ({formatInr(shipment.cod_amount)})
              </p>
              <div className="px-gutter-sm py-gutter-xs bg-warm-paper border border-outline rounded-sm font-mono text-mono-sm text-on-surface break-all">
                {shipment.payment_link}
              </div>
              <p className="font-label text-label-sm text-primary">{ui.paymentLinkNote}</p>
            </article>
          )}

          {/* Status Banner: Pending TMS write */}
          {isPendingWrite && (
            <div
              role="status"
              className="bg-surface border border-outline-strong rounded-md p-gutter-md flex items-start gap-gutter-sm"
            >
              <span className="material-symbols-outlined text-[20px] text-on-surface-muted shrink-0" aria-hidden="true">
                hourglass_top
              </span>
              <div className="flex flex-col gap-gutter-xs">
                <span className="font-title text-title-sm text-on-surface">{ui.bannerPendingTitle}</span>
                <span className="font-body text-body-sm text-on-surface-muted">{ui.bannerPendingBody}</span>
              </div>
            </div>
          )}

          {/* Status Banner: Write needs retry / failed */}
          {isWriteFailed && !isPendingWrite && (
            <div
              role="alert"
              className="bg-surface-brick border border-brick rounded-md p-gutter-md flex flex-col gap-gutter-sm"
            >
              <div className="flex items-start gap-gutter-sm">
                <span className="material-symbols-outlined text-[20px] text-brick shrink-0" aria-hidden="true">
                  error
                </span>
                <div className="flex flex-col gap-gutter-xs">
                  <h2 className="font-title text-title-sm text-on-surface-brick">{ui.bannerRetryTitle}</h2>
                  <p className="font-body text-body-sm text-on-surface-brick">{ui.bannerRetryBody}</p>
                  {conversation?.last_write?.last_error && (
                    <p className="font-mono text-mono-sm text-on-surface-brick">
                      {conversation.last_write.last_error}
                    </p>
                  )}
                </div>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRetryLastWrite()}
                className="self-start px-gutter-md py-gutter-xs min-h-[40px] bg-brick hover:bg-on-surface-brick text-on-brick rounded font-label text-label-sm disabled:opacity-50"
              >
                {ui.retryButton}
              </button>
            </div>
          )}

          {/* Status Banner: Confirmed Rescue (explicitly NOT delivered yet) */}
          {isConfirmedRescue && shipment && (
            <article className="bg-surface border border-primary rounded-md p-gutter-md flex flex-col gap-gutter-sm animate-confirmation-lift">
              <div className="flex items-start gap-gutter-sm">
                <span className="material-symbols-outlined text-[22px] text-primary shrink-0" aria-hidden="true">
                  check_circle
                </span>
                <div className="flex flex-col gap-gutter-xs">
                  <h2 className="font-headline text-headline-md text-on-surface">
                    {shipment.status === "resolved_reattempt"
                      ? ui.bannerConfirmedReattemptTitle
                      : shipment.status === "resolved_address"
                        ? ui.bannerConfirmedAddressTitle
                        : ui.bannerConfirmedPrepaidTitle}
                  </h2>
                  <p className="font-label text-label-sm text-primary">
                    {ui.bannerConfirmedNotDeliveredNote}
                  </p>
                </div>
              </div>
              <dl className="border-t border-outline pt-gutter-sm flex flex-col gap-1">
                {shipment.scheduled_date && (
                  <div className="flex justify-between gap-gutter-sm">
                    <dt className="font-label text-label-sm text-on-surface-muted">{ui.summaryDate}</dt>
                    <dd className="font-mono text-mono-sm text-on-surface">
                      {shipment.scheduled_date}
                      {shipment.scheduled_slot ? ` · ${ui.slots[shipment.scheduled_slot]?.title || shipment.scheduled_slot}` : ""}
                    </dd>
                  </div>
                )}
                <div className="flex justify-between gap-gutter-sm">
                  <dt className="font-label text-label-sm text-on-surface-muted">{ui.summaryAddress}</dt>
                  <dd className="font-body text-body-sm text-on-surface text-right max-w-[68%]">
                    {formattedAddress}
                  </dd>
                </div>
              </dl>
            </article>
          )}

          {/* Status Banner: Confirmed RTO */}
          {isConfirmedRto && (
            <div className="bg-surface-brick border border-brick rounded-md p-gutter-md flex items-start gap-gutter-sm animate-confirmation-lift">
              <span className="material-symbols-outlined text-[20px] text-brick shrink-0" aria-hidden="true">
                assignment_return
              </span>
              <div className="flex flex-col gap-gutter-xs">
                <h2 className="font-title text-title-sm text-on-surface-brick">{ui.bannerConfirmedRtoTitle}</h2>
                <p className="font-body text-body-sm text-on-surface-brick">{ui.bannerConfirmedRtoBody}</p>
              </div>
            </div>
          )}

          {/* Status Banner: Human Handoff / Bot Paused */}
          {isBotPaused && !isOptedOut && (
            <div
              role="status"
              className="bg-surface-tint border border-primary rounded-md p-gutter-md flex items-start gap-gutter-sm"
            >
              <span className="material-symbols-outlined text-[20px] text-primary shrink-0" aria-hidden="true">
                support_agent
              </span>
              <div className="flex flex-col gap-gutter-xs">
                <h2 className="font-title text-title-sm text-on-surface">{ui.bannerHandoffTitle}</h2>
                <p className="font-body text-body-sm text-on-surface-muted">{ui.bannerHandoffBody}</p>
              </div>
            </div>
          )}

          {/* Status Banner: Opted Out (STOP) */}
          {isOptedOut && (
            <div
              role="status"
              className="bg-surface border border-outline-strong rounded-md p-gutter-md flex items-start gap-gutter-sm"
            >
              <span className="material-symbols-outlined text-[20px] text-on-surface-muted shrink-0" aria-hidden="true">
                notifications_off
              </span>
              <div className="flex flex-col gap-gutter-xs">
                <h2 className="font-title text-title-sm text-on-surface">{ui.bannerOptOutTitle}</h2>
                <p className="font-body text-body-sm text-on-surface-muted">{ui.bannerOptOutBody}</p>
              </div>
            </div>
          )}

          {/* Status Banner: Closed Politely (abuse, no RTO) */}
          {isClosedPolite && !isOptedOut && (
            <div className="bg-surface border border-outline rounded-md p-gutter-md flex items-start gap-gutter-sm">
              <span className="material-symbols-outlined text-[20px] text-on-surface-muted shrink-0" aria-hidden="true">
                block
              </span>
              <div className="flex flex-col gap-gutter-xs">
                <h2 className="font-title text-title-sm text-on-surface">{ui.bannerClosedTitle}</h2>
                <p className="font-body text-body-sm text-on-surface-muted">{ui.bannerClosedBody}</p>
              </div>
            </div>
          )}

          {/* Inline Pending Action Confirmation Card (ONLY when complete & awaiting_confirmation!) */}
          {isPendingReadyToConfirm &&
            conversation?.pending_action &&
            sheetMode === "none" &&
            !isOptedOut &&
            !isBotPaused &&
            !isPendingWrite && (
              <article className="bg-surface border-2 border-primary rounded-md p-gutter-md flex flex-col gap-gutter-md animate-confirmation-lift">
                <div className="flex flex-col gap-gutter-xs">
                  <div className="flex items-center gap-gutter-xs text-primary">
                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                      rate_review
                    </span>
                    <h2 className="font-title text-title-sm">{ui.pendingActionTitle}</h2>
                  </div>
                  <p className="font-body text-body-sm text-on-surface-muted">
                    {ui.pendingActionHint}
                  </p>
                </div>

                <dl className="border-t border-b border-outline py-gutter-sm flex flex-col gap-gutter-xs">
                  <div className="flex justify-between gap-gutter-sm">
                    <dt className="font-label text-label-sm text-on-surface-muted">
                      {ui.summaryAction}
                    </dt>
                    <dd className="font-label text-label-sm text-on-surface text-right">
                      {ui.actionTypeLabels[conversation.pending_action.action_type] ||
                        conversation.pending_action.action_type}
                    </dd>
                  </div>
                  <div className="pt-1">
                    <p className="font-body text-body-md text-on-surface">
                      {conversation.pending_action.summary}
                    </p>
                  </div>
                </dl>

                <div className="flex flex-col gap-gutter-xs">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handlePendingDecision("confirm")}
                    className={`w-full min-h-[44px] px-gutter-md py-gutter-sm rounded font-label text-label-lg disabled:opacity-50 ${
                      conversation.pending_action.action_type === "rto"
                        ? "bg-brick hover:bg-on-surface-brick text-on-brick"
                        : "bg-primary hover:bg-primary-hover text-on-primary"
                    }`}
                  >
                    {conversation.pending_action.action_type === "payment_mode"
                      ? ui.confirmPrepaidButton
                      : conversation.pending_action.action_type === "rto"
                        ? ui.confirmRtoButton
                        : conversation.pending_action.action_type === "address"
                          ? ui.confirmAddressButton
                          : ui.confirmReattemptButton}
                  </button>
                  <div className="grid grid-cols-2 gap-gutter-xs">
                    {(conversation.pending_action.action_type === "reattempt" ||
                      conversation.pending_action.action_type === "address") && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handlePendingDecision("edit")}
                        className="min-h-[40px] px-gutter-sm py-gutter-xs bg-surface hover:bg-surface-muted border border-outline-strong rounded font-label text-label-sm text-on-surface disabled:opacity-50"
                      >
                        {ui.editButton}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handlePendingDecision("cancel")}
                      className={`min-h-[40px] px-gutter-sm py-gutter-xs bg-surface hover:bg-surface-muted border border-outline-strong rounded font-label text-label-sm text-on-surface disabled:opacity-50 ${
                        conversation.pending_action.action_type === "reattempt" ||
                        conversation.pending_action.action_type === "address"
                          ? ""
                          : "col-span-2"
                      }`}
                    >
                      {ui.cancelButton}
                    </button>
                  </div>
                </div>
              </article>
            )}

          {/* Inline Sheet: Reschedule Picker */}
          {conversation && sheetMode === "reschedule-pick" && !isOptedOut && !isBotPaused && (
            <section className="bg-surface border border-primary rounded-md p-gutter-md flex flex-col gap-gutter-md animate-confirmation-lift">
              <div className="flex items-start justify-between gap-gutter-sm">
                <div>
                  <h2 className="font-headline text-headline-md text-on-surface">
                    {ui.rescheduleTitle}
                  </h2>
                  <p className="font-body text-body-sm text-on-surface-muted">
                    {ui.selectDateLabel} · {ui.sundayNote}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSheetMode("none")}
                  aria-label={ui.cancelButton}
                  className="p-1 text-on-surface-muted hover:text-on-surface"
                >
                  <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
                    close
                  </span>
                </button>
              </div>

              {conversation.available_dates.length === 0 ? (
                <p className="font-body text-body-sm text-on-surface-muted">{ui.noDatesAvailable}</p>
              ) : (
                <div className="grid grid-cols-2 gap-gutter-xs" role="group" aria-label={ui.selectDateLabel}>
                  {conversation.available_dates.map((d) => {
                    const active = selectedDate === d.date;
                    return (
                      <button
                        key={d.date}
                        type="button"
                        disabled={d.disabled}
                        aria-pressed={active}
                        onClick={() => setSelectedDate(d.date)}
                        className={`min-h-[44px] px-gutter-sm py-gutter-xs rounded border text-left transition-colors duration-state-change ease-state-change disabled:opacity-40 disabled:cursor-not-allowed ${
                          active
                            ? "bg-surface-tint border-primary text-on-surface"
                            : "bg-surface border-outline text-on-surface-muted hover:bg-warm-paper"
                        }`}
                      >
                        <span className="block font-label text-label-sm">{d.label}</span>
                        <span className="block font-mono text-mono-sm text-on-surface-muted tabular-nums">
                          {d.date}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-col gap-gutter-xs">
                <p className="font-label text-label-sm text-on-surface">{ui.selectSlotLabel}</p>
                <div className="grid grid-cols-3 gap-gutter-xs" role="group" aria-label={ui.selectSlotLabel}>
                  {DELIVERY_SLOTS.map((slot) => {
                    const active = selectedSlot === slot;
                    const sInfo = ui.slots[slot];
                    return (
                      <button
                        key={slot}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setSelectedSlot(slot)}
                        className={`min-h-[52px] px-gutter-xs py-gutter-xs rounded border text-center transition-colors duration-state-change ease-state-change ${
                          active
                            ? "bg-surface-tint border-primary text-on-surface"
                            : "bg-surface border-outline text-on-surface-muted hover:bg-warm-paper"
                        }`}
                      >
                        <span className="block font-label text-label-sm">{sInfo.title}</span>
                        <span className="block font-mono text-mono-sm text-on-surface-muted">
                          {sInfo.window}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex gap-gutter-xs">
                <button
                  type="button"
                  onClick={() => setSheetMode("none")}
                  className="min-h-[44px] px-gutter-md py-gutter-sm bg-surface hover:bg-surface-muted border border-outline-strong text-on-surface rounded font-label text-label-sm"
                >
                  {ui.cancelButton}
                </button>
                <button
                  type="button"
                  disabled={!selectedDate}
                  onClick={() => setSheetMode("reschedule-review")}
                  className="flex-1 min-h-[44px] px-gutter-md py-gutter-sm bg-primary hover:bg-primary-hover text-on-primary rounded font-label text-label-lg disabled:opacity-50"
                >
                  {ui.reviewButton}
                </button>
              </div>
            </section>
          )}

          {/* Inline Sheet: Reschedule Confirmation Review (matches RescheduleConfirmation.html) */}
          {conversation && sheetMode === "reschedule-review" && shipment && (
            <article className="bg-surface border border-primary rounded-md p-gutter-md flex flex-col gap-gutter-md animate-confirmation-lift">
              <header className="flex flex-col gap-gutter-xs">
                <h2 className="font-headline text-headline-md text-on-surface">
                  {ui.rescheduleReviewTitle}
                </h2>
                <p className="font-body text-body-sm text-on-surface-muted">
                  {ui.rescheduleSubtitle}
                </p>
              </header>

              <dl className="border-t border-b border-outline py-gutter-md flex flex-col gap-gutter-sm">
                <div className="flex justify-between gap-gutter-sm">
                  <dt className="font-label text-label-sm text-on-surface-muted">{ui.summaryDate}</dt>
                  <dd className="font-label text-label-lg text-on-surface text-right">
                    {selectedDateObj?.label || selectedDate}{" "}
                    <span className="font-mono text-mono-sm text-on-surface-muted">({selectedDate})</span>
                  </dd>
                </div>
                <div className="flex justify-between gap-gutter-sm">
                  <dt className="font-label text-label-sm text-on-surface-muted">{ui.summarySlot}</dt>
                  <dd className="font-label text-label-lg text-on-surface text-right">
                    {ui.slots[selectedSlot].title} ({ui.slots[selectedSlot].window})
                  </dd>
                </div>
                <div className="flex justify-between gap-gutter-sm">
                  <dt className="font-label text-label-sm text-on-surface-muted">{ui.summaryAddress}</dt>
                  <dd className="font-body text-body-sm text-on-surface text-right max-w-[65%]">
                    {formattedAddress}
                  </dd>
                </div>
              </dl>

              <div className="flex flex-col gap-gutter-xs">
                <button
                  type="button"
                  disabled={busy || !isSelectedDateValid || !DELIVERY_SLOTS.includes(selectedSlot)}
                  onClick={() => void handleConfirmReschedule()}
                  className="w-full min-h-[44px] px-gutter-md py-gutter-sm bg-primary hover:bg-primary-hover text-on-primary rounded font-label text-label-lg disabled:opacity-50"
                >
                  {busy ? ui.bannerPendingTitle : ui.confirmReattemptButton}
                </button>
                <div className="grid grid-cols-2 gap-gutter-xs">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setSheetMode("reschedule-pick")}
                    className="min-h-[40px] px-gutter-sm py-gutter-xs bg-surface hover:bg-surface-muted text-on-surface border border-outline-strong rounded font-label text-label-sm"
                  >
                    {ui.editButton}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setSheetMode("none")}
                    className="min-h-[40px] px-gutter-sm py-gutter-xs bg-surface hover:bg-surface-muted text-on-surface border border-outline-strong rounded font-label text-label-sm"
                  >
                    {ui.cancelButton}
                  </button>
                </div>
              </div>
            </article>
          )}

          {/* Inline Sheet: Address Correction (matches AddressCorrection.html) */}
          {conversation && sheetMode === "address" && !isOptedOut && !isBotPaused && (
            <form
              onSubmit={(e) => void handleConfirmAddress(e)}
              noValidate
              className="bg-surface border border-primary rounded-md p-gutter-md flex flex-col gap-gutter-md animate-confirmation-lift"
            >
              <header className="flex items-start justify-between gap-gutter-sm">
                <div className="flex flex-col gap-gutter-xs">
                  <h2 className="font-headline text-headline-md text-on-surface">
                    {ui.addressTitle}
                  </h2>
                  <p className="font-body text-body-sm text-on-surface-muted">
                    {ui.addressSubtitle}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSheetMode("none")}
                  aria-label={ui.cancelButton}
                  className="p-1 text-on-surface-muted hover:text-on-surface"
                >
                  <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
                    close
                  </span>
                </button>
              </header>

              <label className="flex flex-col gap-gutter-xs">
                <span className="font-label text-label-lg text-on-surface">{ui.fieldLine1}</span>
                <input
                  type="text"
                  value={addrLine1}
                  onChange={(e) => {
                    setAddrLine1(e.target.value);
                    setAddrValidationError(null);
                  }}
                  required
                  className="w-full min-h-[44px] px-gutter-sm py-gutter-xs bg-surface text-on-surface border border-outline-strong rounded font-body text-body-md focus:border-primary focus:ring-2 focus:ring-primary focus:outline-none"
                />
              </label>

              <label className="flex flex-col gap-gutter-xs">
                <span className="font-label text-label-lg text-on-surface">{ui.fieldLandmark}</span>
                <input
                  type="text"
                  value={addrLandmark}
                  onChange={(e) => setAddrLandmark(e.target.value)}
                  className="w-full min-h-[44px] px-gutter-sm py-gutter-xs bg-surface text-on-surface border border-outline-strong rounded font-body text-body-md focus:border-primary focus:ring-2 focus:ring-primary focus:outline-none"
                />
              </label>

              <div className="grid grid-cols-2 gap-gutter-sm">
                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-lg text-on-surface">{ui.fieldCity}</span>
                  <input
                    type="text"
                    value={addrCity}
                    onChange={(e) => {
                      setAddrCity(e.target.value);
                      setAddrValidationError(null);
                    }}
                    required
                    className="w-full min-h-[44px] px-gutter-sm py-gutter-xs bg-surface text-on-surface border border-outline-strong rounded font-body text-body-md focus:border-primary focus:ring-2 focus:ring-primary focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-lg text-on-surface">{ui.fieldPincode}</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    value={addrPin}
                    onChange={(e) => {
                      const val = e.target.value.replace(/\D/g, "").slice(0, 6);
                      setAddrPin(val);
                      setAddrValidationError(null);
                      if (val !== pinCheckedValue) {
                        setPinResult(null);
                      }
                    }}
                    aria-invalid={Boolean(pinResult && !pinResult.serviceable)}
                    className={`w-full min-h-[44px] px-gutter-sm py-gutter-xs border rounded font-mono text-mono-md focus:ring-2 focus:outline-none ${
                      pinResult && !pinResult.serviceable
                        ? "bg-surface-brick text-on-surface-brick border-brick focus:border-brick focus:ring-brick"
                        : "bg-surface text-on-surface border-outline-strong focus:border-primary focus:ring-primary"
                    }`}
                  />
                </label>
              </div>

              <button
                type="button"
                disabled={pinChecking || addrPin.trim().length === 0}
                onClick={() => void handleCheckPin()}
                className="w-full min-h-[40px] inline-flex items-center justify-center gap-gutter-xs px-gutter-md py-gutter-xs bg-surface hover:bg-surface-muted border border-outline-strong text-on-surface rounded font-label text-label-sm disabled:opacity-50"
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  location_searching
                </span>
                <span>{pinChecking ? ui.checkingPin : ui.checkPinButton}</span>
              </button>

              {pinResult && pinCheckedValue === addrPin.trim() && (
                <div
                  role={pinResult.serviceable ? "status" : "alert"}
                  className={`rounded border p-gutter-sm flex items-start gap-gutter-xs ${
                    pinResult.serviceable
                      ? "bg-primary-container border-primary text-on-primary-container"
                      : "bg-surface-brick border-brick text-on-surface-brick"
                  }`}
                >
                  <span className="material-symbols-outlined text-[18px] shrink-0" aria-hidden="true">
                    {pinResult.serviceable ? "check_circle" : "error"}
                  </span>
                  <div className="flex flex-col gap-0.5">
                    <span className="font-label text-label-sm">
                      {!pinResult.valid_format
                        ? ui.pinFormatError
                        : pinResult.serviceable
                          ? ui.pinServiceable
                          : ui.pinUnserviceable}
                    </span>
                    {pinResult.message && (
                      <span className="font-body text-body-sm">{pinResult.message}</span>
                    )}
                    {pinResult.city && pinResult.serviceable && (
                      <span className="font-mono text-mono-sm">
                        {pinResult.city}
                        {pinResult.state ? `, ${pinResult.state}` : ""}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {addrValidationError && (
                <div
                  role="alert"
                  className="bg-surface-brick border border-brick rounded p-gutter-sm flex items-start gap-gutter-xs"
                >
                  <span className="material-symbols-outlined text-[18px] text-brick shrink-0" aria-hidden="true">
                    error
                  </span>
                  <span className="font-body text-body-sm text-on-surface-brick">
                    {addrValidationError}
                  </span>
                </div>
              )}

              <div className="flex gap-gutter-xs">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setSheetMode("none")}
                  className="min-h-[44px] px-gutter-md py-gutter-sm bg-surface hover:bg-surface-muted border border-outline-strong text-on-surface rounded font-label text-label-sm"
                >
                  {ui.cancelButton}
                </button>
                <button
                  type="submit"
                  disabled={busy || Boolean(pinResult && !pinResult.serviceable && pinCheckedValue === addrPin.trim())}
                  className="flex-1 min-h-[44px] px-gutter-md py-gutter-sm bg-primary hover:bg-primary-hover text-on-primary rounded font-label text-label-lg disabled:opacity-50"
                >
                  {busy ? ui.bannerPendingTitle : ui.confirmAddressButton}
                </button>
              </div>
            </form>
          )}

          <div ref={threadEndRef} />
        </main>

        {/* Quick Action Dock */}
        {conversation && !isOptedOut && !isBotPaused && (
          <section className="bg-surface border-t border-outline px-gutter-md py-gutter-sm flex flex-col gap-gutter-xs">
            <div className="flex flex-wrap gap-gutter-xs">
              {allowedActions.includes("reattempt") && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => openRescheduleSheet()}
                  className="px-gutter-sm py-gutter-xs min-h-[36px] bg-surface hover:bg-surface-tint text-primary border border-primary rounded font-label text-label-sm"
                >
                  {ui.actionPickDate}
                </button>
              )}
              {allowedActions.includes("address") && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => openAddressSheet()}
                  className="px-gutter-sm py-gutter-xs min-h-[36px] bg-surface hover:bg-surface-muted text-on-surface border border-outline-strong rounded font-label text-label-sm"
                >
                  {ui.actionFixAddress}
                </button>
              )}
              {conversation.quick_replies
                .filter((qr) => {
                  const v = qr.value.toLowerCase();
                  return v !== "open_reschedule" && v !== "open_address";
                })
                .map((qr) => (
                  <button
                    key={qr.id}
                    type="button"
                    disabled={busy}
                    onClick={() => handleQuickReply(qr.label, qr.value)}
                    className="px-gutter-sm py-gutter-xs min-h-[36px] bg-surface hover:bg-surface-muted text-on-surface border border-outline-strong rounded font-label text-label-sm disabled:opacity-50"
                  >
                    {qr.label}
                  </button>
                ))}
            </div>
          </section>
        )}

        {/* Message Composer */}
        <footer className="bg-surface border-t border-outline px-gutter-md py-gutter-sm sticky bottom-0">
          <form onSubmit={handleComposerSubmit} className="flex items-center gap-gutter-sm">
            <label htmlFor="customer-composer-input" className="sr-only">
              {ui.composerPlaceholder}
            </label>
            <input
              id="customer-composer-input"
              type="text"
              value={composerText}
              disabled={composerDisabled}
              onChange={(e) => setComposerText(e.target.value)}
              placeholder={
                isOptedOut
                  ? ui.composerDisabledOptOut
                  : isClosedPolite
                    ? ui.bannerClosedTitle
                    : isBotPaused
                      ? ui.composerDisabledPaused
                      : ui.composerPlaceholder
              }
              className="flex-1 min-h-[44px] px-gutter-sm py-gutter-xs bg-surface text-on-surface border border-outline-strong rounded font-body text-body-md placeholder:text-on-surface-muted focus:border-primary focus:ring-2 focus:ring-primary focus:outline-none disabled:bg-surface-muted disabled:cursor-not-allowed"
            />
            <button
              type="submit"
              disabled={composerDisabled || composerText.trim().length === 0}
              aria-label={ui.sendLabel}
              className="inline-flex items-center justify-center w-[44px] h-[44px] bg-primary hover:bg-primary-hover text-on-primary rounded transition-colors duration-state-change ease-state-change disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
            >
              <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
                send
              </span>
            </button>
          </form>
        </footer>
      </div>

      {/* Demo Case Switcher Modal/Drawer */}
      {drawerOpen && (
        <div
          className="fixed inset-0 z-50 bg-on-surface/40 flex items-end sm:items-center justify-center p-0 sm:p-gutter-md"
          role="dialog"
          aria-modal="true"
          aria-label={ui.demoCasesTitle}
          onClick={() => setDrawerOpen(false)}
        >
          <div
            className="w-full max-w-md max-h-[85vh] bg-surface border border-outline rounded-t-lg sm:rounded-md flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="px-gutter-md py-gutter-sm bg-surface-muted border-b border-outline flex items-center justify-between gap-gutter-sm">
              <h2 className="font-headline text-headline-md text-on-surface">{ui.demoCasesTitle}</h2>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label={ui.close}
                className="p-1 text-on-surface-muted hover:text-on-surface"
              >
                <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
                  close
                </span>
              </button>
            </header>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                const clean = manualAwb.trim();
                if (!clean) return;
                setDrawerOpen(false);
                navigate(`/chat/${encodeURIComponent(clean)}`);
              }}
              className="p-gutter-md border-b border-outline bg-warm-paper flex gap-gutter-xs"
            >
              <label htmlFor="manual-awb-input" className="sr-only">
                {ui.enterAwbPlaceholder}
              </label>
              <input
                id="manual-awb-input"
                type="text"
                value={manualAwb}
                onChange={(e) => setManualAwb(e.target.value)}
                placeholder={ui.enterAwbPlaceholder}
                className="flex-1 min-h-[40px] px-gutter-sm bg-surface border border-outline-strong rounded font-mono text-mono-sm"
              />
              <button
                type="submit"
                className="min-h-[40px] px-gutter-md bg-primary hover:bg-primary-hover text-on-primary rounded font-label text-label-sm"
              >
                {ui.openAwb}
              </button>
            </form>

            <div className="flex-1 overflow-y-auto divide-y divide-outline">
              {demoLoading && (
                <p className="p-gutter-md font-body text-body-sm text-on-surface-muted">
                  {ui.loadingChat}
                </p>
              )}
              {demoError && (
                <p className="p-gutter-md font-body text-body-sm text-on-surface-brick bg-surface-brick">
                  {demoError}
                </p>
              )}
              {!demoLoading && !demoError && demoCases.length === 0 && (
                <p className="p-gutter-md font-body text-body-sm text-on-surface-muted">
                  {ui.demoCasesEmpty}
                </p>
              )}
              {demoCases.map((c) => {
                const meta = getShipmentStatusMeta(c.status);
                const selected = c.awb === shipment?.awb;
                return (
                  <button
                    key={c.awb}
                    type="button"
                    onClick={() => {
                      setDrawerOpen(false);
                      navigate(`/chat/${encodeURIComponent(c.awb)}`);
                    }}
                    className={`w-full text-left px-gutter-md py-gutter-sm flex flex-col gap-1 transition-colors ${
                      selected ? "bg-surface-tint" : "bg-surface hover:bg-warm-paper"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-gutter-sm">
                      <span className="font-mono text-mono-sm text-on-surface tabular-nums">
                        {c.awb}
                      </span>
                      <StatusBadge label={meta.label} tone={meta.tone} />
                    </div>
                    <div className="flex items-center justify-between gap-gutter-sm">
                      <span className="font-title text-title-sm text-on-surface truncate">
                        {c.brand} · {c.city}
                      </span>
                      <span className="font-mono text-mono-sm text-on-surface-muted tabular-nums shrink-0">
                        {c.cod_amount > 0 ? `COD ${formatInr(c.cod_amount)}` : "Prepaid"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-gutter-sm">
                      <span className="font-body text-body-sm text-on-surface-muted truncate">
                        {getLocalizedReason(effectiveLang, c.reason_code)}
                      </span>
                      {c.preferred_language && (
                        <span className="font-mono text-mono-sm text-primary shrink-0">
                          {formatLanguageLabel(c.preferred_language)}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
