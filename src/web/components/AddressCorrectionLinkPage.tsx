import React, { useEffect, useState } from "react";
import type { PincodeCheckResult } from "@shared/contracts";
import { checkPincode } from "../api";
import { navigate } from "../router";

interface ActionLinkMeta {
  purpose: string;
  awb: string;
  expires_at: string;
  shipment: {
    brand: string;
    cod_amount: number;
    payment_mode: string;
    address_line1: string;
    address_landmark: string;
    address_city: string;
    address_pincode: string;
    status: string;
  };
}

export function AddressCorrectionLinkPage({ token }: { token: string }) {
  const [meta, setMeta] = useState<ActionLinkMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [house, setHouse] = useState("");
  const [building, setBuilding] = useState("");
  const [street, setStreet] = useState("");
  const [locality, setLocality] = useState("");
  const [landmark, setLandmark] = useState("");
  const [city, setCity] = useState("");
  const [stateName, setStateName] = useState("");
  const [pincode, setPincode] = useState("");
  const [instructions, setInstructions] = useState("");
  const [pinRes, setPinRes] = useState<PincodeCheckResult | null>(null);
  const [pinBusy, setPinBusy] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await fetch(`/api/action-links/${encodeURIComponent(token)}`);
        const data = (await res.json()) as ActionLinkMeta & { error?: string };
        if (cancelled) return;
        if (!res.ok) {
          setErrorMsg(data.error || "Invalid or expired address link.");
          return;
        }
        setMeta(data);
        setHouse(data.shipment.address_line1 || "");
        setLandmark(data.shipment.address_landmark || "");
        setCity(data.shipment.address_city || "");
        setPincode(data.shipment.address_pincode || "");
      } catch {
        if (!cancelled) setErrorMsg("Unable to validate address correction link.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleCheckPin = async () => {
    setPinBusy(true);
    setErrorMsg(null);
    try {
      const res = await checkPincode(pincode.trim());
      setPinRes(res);
      if (res.city && !city.trim()) setCity(res.city);
      if (res.state && !stateName.trim()) setStateName(res.state);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "PIN check failed.");
    } finally {
      setPinBusy(false);
    }
  };

  const handleSubmit = async () => {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/action-links/${encodeURIComponent(token)}/address`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          house,
          building,
          street,
          locality,
          landmark,
          city,
          state: stateName,
          pincode,
          instructions,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string; status?: string };
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error || `Address update status: ${data.status || "failed"}`);
        return;
      }
      setDone(true);
    } catch {
      setErrorMsg("Network error submitting address correction.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-warm-paper text-on-surface flex flex-col">
      <div className="max-w-md w-full mx-auto min-h-screen bg-surface border-x border-outline flex flex-col">
        <header className="px-gutter-md py-gutter-sm bg-surface-muted border-b border-outline flex items-center justify-between gap-gutter-sm">
          <div className="flex items-center gap-gutter-xs">
            <span className="material-symbols-outlined text-[18px] text-primary" aria-hidden="true">
              location_on
            </span>
            <span className="font-headline text-headline-md">Address Correction</span>
          </div>
          {meta && <span className="font-mono text-mono-sm text-on-surface-muted">{meta.awb}</span>}
        </header>

        <main className="flex-1 p-gutter-md flex flex-col gap-gutter-md">
          {loading && <p className="font-body text-body-md text-on-surface-muted">Validating secure link…</p>}

          {errorMsg && (
            <div role="alert" className="bg-surface-brick border border-brick rounded-md p-gutter-md text-on-surface-brick font-body text-body-sm">
              {errorMsg}
            </div>
          )}

          {done && meta && (
            <div className="bg-primary-container border border-primary rounded-md p-gutter-lg flex flex-col gap-gutter-sm">
              <h1 className="font-headline text-headline-md text-on-primary-container">Address updated in TMS</h1>
              <p className="font-body text-body-sm text-on-primary-container">
                Updated address saved for <strong>{meta.awb}</strong>. Return to chat to confirm your re-attempt date and slot.
              </p>
              <button
                type="button"
                onClick={() => navigate(`/chat/${encodeURIComponent(meta.awb)}`)}
                className="min-h-[44px] bg-primary text-on-primary rounded font-label text-label-lg"
              >
                Back to Chat
              </button>
            </div>
          )}

          {!loading && meta && !done && (
            <>
              <div className="bg-warm-paper border border-outline rounded p-gutter-sm font-body text-body-sm text-on-surface-muted">
                Secure link for <strong>{meta.shipment.brand}</strong> · expires{" "}
                <span className="font-mono text-mono-sm">{new Date(meta.expires_at).toLocaleString()}</span>
              </div>

              {!reviewing ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!house.trim() && !street.trim()) {
                      setErrorMsg("Enter house/flat number or street.");
                      return;
                    }
                    if (!city.trim() || !/^\d{6}$/.test(pincode.trim())) {
                      setErrorMsg("City and valid 6-digit PIN code are required.");
                      return;
                    }
                    setErrorMsg(null);
                    setReviewing(true);
                  }}
                  className="flex flex-col gap-gutter-sm"
                >
                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-sm">House / Flat No. *</span>
                    <input value={house} onChange={(e) => setHouse(e.target.value)} className="min-h-[42px] px-3 border border-outline-strong rounded" required />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-sm">Building Name</span>
                    <input value={building} onChange={(e) => setBuilding(e.target.value)} className="min-h-[42px] px-3 border border-outline-strong rounded" />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-sm">Street</span>
                    <input value={street} onChange={(e) => setStreet(e.target.value)} className="min-h-[42px] px-3 border border-outline-strong rounded" />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-sm">Locality</span>
                    <input value={locality} onChange={(e) => setLocality(e.target.value)} className="min-h-[42px] px-3 border border-outline-strong rounded" />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-sm">Landmark</span>
                    <input value={landmark} onChange={(e) => setLandmark(e.target.value)} className="min-h-[42px] px-3 border border-outline-strong rounded" />
                  </label>
                  <div className="grid grid-cols-2 gap-gutter-sm">
                    <label className="flex flex-col gap-1">
                      <span className="font-label text-label-sm">City *</span>
                      <input value={city} onChange={(e) => setCity(e.target.value)} className="min-h-[42px] px-3 border border-outline-strong rounded" required />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="font-label text-label-sm">State</span>
                      <input value={stateName} onChange={(e) => setStateName(e.target.value)} className="min-h-[42px] px-3 border border-outline-strong rounded" />
                    </label>
                  </div>
                  <div className="flex items-end gap-gutter-xs">
                    <label className="flex-1 flex flex-col gap-1">
                      <span className="font-label text-label-sm">PIN Code *</span>
                      <input
                        value={pincode}
                        maxLength={6}
                        inputMode="numeric"
                        onChange={(e) => {
                          setPincode(e.target.value.replace(/\D/g, "").slice(0, 6));
                          setPinRes(null);
                        }}
                        className="min-h-[42px] px-3 border border-outline-strong rounded font-mono"
                        required
                      />
                    </label>
                    <button
                      type="button"
                      disabled={pinBusy || pincode.length !== 6}
                      onClick={() => void handleCheckPin()}
                      className="min-h-[42px] px-3 bg-surface border border-outline-strong rounded font-label text-label-sm disabled:opacity-50"
                    >
                      {pinBusy ? "Checking…" : "Check PIN"}
                    </button>
                  </div>
                  {pinRes && (
                    <p
                      className={`p-2 rounded border font-body text-body-sm ${
                        pinRes.serviceable
                          ? "bg-primary-container border-primary text-on-primary-container"
                          : "bg-surface-brick border-brick text-on-surface-brick"
                      }`}
                    >
                      {pinRes.message}
                    </p>
                  )}
                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-sm">Delivery instructions</span>
                    <input value={instructions} onChange={(e) => setInstructions(e.target.value)} className="min-h-[42px] px-3 border border-outline-strong rounded" />
                  </label>
                  <button type="submit" className="min-h-[44px] mt-2 bg-primary hover:bg-primary-hover text-on-primary rounded font-label text-label-lg">
                    Review Address
                  </button>
                </form>
              ) : (
                <div className="bg-surface border border-primary rounded-md p-gutter-md flex flex-col gap-gutter-md">
                  <h1 className="font-headline text-headline-md">Review &amp; Confirm Address</h1>
                  <p className="font-body text-body-md">
                    {[house, building, street, locality].filter(Boolean).join(", ")}
                    {landmark ? ` (Landmark: ${landmark})` : ""}
                    <br />
                    {[city, stateName, pincode].filter(Boolean).join(", ")}
                    {instructions ? <><br />Note: {instructions}</> : null}
                  </p>
                  <div className="flex gap-gutter-xs">
                    <button type="button" onClick={() => setReviewing(false)} className="min-h-[44px] px-4 border border-outline-strong rounded font-label text-label-sm">
                      Edit
                    </button>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => void handleSubmit()}
                      className="flex-1 min-h-[44px] bg-primary hover:bg-primary-hover text-on-primary rounded font-label text-label-lg disabled:opacity-50"
                    >
                      {submitting ? "Updating TMS…" : "Confirm Address Update"}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
