import { useEffect, useState } from "react";
import { formatInr } from "../format";
import { navigate } from "../router";

interface PaymentLinkMeta {
  awb: string;
  expires_at: string;
  is_simulated: boolean;
  shipment: {
    brand: string;
    cod_amount: number;
    payment_mode: string;
    status: string;
  };
}

export function PaymentLinkPage({ token }: { token: string }) {
  const [meta, setMeta] = useState<PaymentLinkMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ payment_status: string; message?: string; external_ref?: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/action-links/${encodeURIComponent(token)}`);
        const data = (await res.json()) as PaymentLinkMeta & { error?: string };
        if (cancelled) return;
        if (!res.ok) {
          setErrorMsg(data.error || "Invalid or expired payment link.");
          return;
        }
        setMeta(data);
      } catch {
        if (!cancelled) setErrorMsg("Unable to validate payment link.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  const simulate = async (outcome: "success" | "failed" | "pending") => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/action-links/${encodeURIComponent(token)}/pay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ outcome }),
      });
      const data = (await res.json()) as { payment_status: string; message?: string; external_ref?: string; error?: string };
      if (!res.ok && outcome === "success") {
        setErrorMsg(data.error || "Payment update failed.");
        return;
      }
      setResult(data);
    } catch {
      setErrorMsg("Network error simulating payment.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-warm-paper text-on-surface flex flex-col">
      <div className="max-w-md w-full mx-auto min-h-screen bg-surface border-x border-outline flex flex-col">
        <header className="px-gutter-md py-gutter-sm bg-surface-muted border-b border-outline flex items-center justify-between">
          <span className="font-headline text-headline-md">Prepaid Payment (Simulated)</span>
          {meta && <span className="font-mono text-mono-sm text-on-surface-muted">{meta.awb}</span>}
        </header>

        <main className="flex-1 p-gutter-md flex flex-col gap-gutter-md">
          <div className="bg-surface-muted border border-outline-strong rounded-md p-gutter-sm font-body text-body-sm">
            <strong>Sandbox simulation notice:</strong> No real money is charged. Never enter OTPs, card numbers, UPI PINs, or banking credentials here. Opening this page does <em>not</em> mark your order prepaid.
          </div>

          {loading && <p className="font-body text-body-md text-on-surface-muted">Validating payment link…</p>}
          {errorMsg && (
            <div role="alert" className="bg-surface-brick border border-brick rounded-md p-gutter-md text-on-surface-brick font-body text-body-sm">
              {errorMsg}
            </div>
          )}

          {meta && !result && (
            <section className="bg-surface border border-outline rounded-md p-gutter-lg flex flex-col gap-gutter-md">
              <div>
                <p className="font-label text-label-sm text-on-surface-muted">Shipment</p>
                <p className="font-title text-title-sm">{meta.shipment.brand} · {meta.awb}</p>
              </div>
              <div>
                <p className="font-label text-label-sm text-on-surface-muted">Amount due</p>
                <p className="font-display text-display-lg tabular-nums">{formatInr(meta.shipment.cod_amount)}</p>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void simulate("success")}
                  className="min-h-[44px] bg-primary hover:bg-primary-hover text-on-primary rounded font-label text-label-lg disabled:opacity-50"
                >
                  Simulate Verified Payment
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void simulate("pending")}
                  className="min-h-[40px] bg-surface border border-outline-strong rounded font-label text-label-sm"
                >
                  Keep Pending (Remains COD)
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void simulate("failed")}
                  className="min-h-[40px] bg-surface-brick border border-brick text-on-surface-brick rounded font-label text-label-sm"
                >
                  Simulate Failed Payment
                </button>
              </div>
            </section>
          )}

          {result && meta && (
            <section className="bg-surface border border-primary rounded-md p-gutter-lg flex flex-col gap-gutter-sm">
              <h1 className="font-headline text-headline-md">
                Payment status: {result.payment_status.toUpperCase()} (simulated)
              </h1>
              {result.external_ref && <p className="font-mono text-mono-sm">Ref: {result.external_ref}</p>}
              {result.message && <p className="font-body text-body-sm text-on-surface-muted">{result.message}</p>}
              <button
                type="button"
                onClick={() => navigate(`/chat/${encodeURIComponent(meta.awb)}`)}
                className="min-h-[44px] bg-primary text-on-primary rounded font-label text-label-lg"
              >
                Return to Chat
              </button>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
