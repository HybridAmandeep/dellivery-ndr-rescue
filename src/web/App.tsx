import { useEffect, useState } from "react";
import { AddressCorrectionLinkPage } from "./components/AddressCorrectionLinkPage";
import { CustomerChatView } from "./components/CustomerChatView";
import { OpsCaseDetailView } from "./components/OpsCaseDetailView";
import { OpsQueueView } from "./components/OpsQueueView";
import { PaymentLinkPage } from "./components/PaymentLinkPage";
import { navigate } from "./router";

type RouteMatch =
  | { kind: "chat"; awb?: string }
  | { kind: "address-link"; token: string }
  | { kind: "pay-link"; token: string }
  | { kind: "ops" }
  | { kind: "ops-case"; id: string }
  | { kind: "not-found"; path: string };

function matchRoute(pathname: string): RouteMatch {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/" || clean === "/chat") {
    return { kind: "chat" };
  }
  const chatAwbMatch = clean.match(/^\/chat\/([^/]+)$/);
  if (chatAwbMatch) {
    return { kind: "chat", awb: decodeURIComponent(chatAwbMatch[1]) };
  }
  const addrMatch = clean.match(/^\/address\/([^/]+)$/);
  if (addrMatch) {
    return { kind: "address-link", token: decodeURIComponent(addrMatch[1]) };
  }
  const payMatch = clean.match(/^\/pay\/([^/]+)$/);
  if (payMatch) {
    return { kind: "pay-link", token: decodeURIComponent(payMatch[1]) };
  }
  if (clean === "/ops") {
    return { kind: "ops" };
  }
  const opsCaseMatch = clean.match(/^\/ops\/cases\/([^/]+)$/);
  if (opsCaseMatch) {
    return { kind: "ops-case", id: decodeURIComponent(opsCaseMatch[1]) };
  }
  return { kind: "not-found", path: pathname };
}

export function App() {
  const [pathname, setPathname] = useState<string>(() =>
    typeof window !== "undefined" ? window.location.pathname : "/"
  );

  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const route = matchRoute(pathname);

  if (route.kind === "chat") {
    return <CustomerChatView awbParam={route.awb} />;
  }
  if (route.kind === "address-link") {
    return <AddressCorrectionLinkPage token={route.token} />;
  }
  if (route.kind === "pay-link") {
    return <PaymentLinkPage token={route.token} />;
  }
  if (route.kind === "ops") {
    return <OpsQueueView />;
  }
  if (route.kind === "ops-case") {
    return <OpsCaseDetailView caseId={route.id} />;
  }

  return (
    <div className="min-h-screen bg-warm-paper flex items-center justify-center p-gutter-md">
      <div className="max-w-sm w-full bg-surface border border-outline rounded-md p-gutter-lg flex flex-col gap-gutter-md">
        <div className="flex items-center gap-gutter-sm text-on-surface">
          <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
            package_2
          </span>
          <h1 className="font-headline text-headline-md">Page not found</h1>
        </div>
        <p className="font-body text-body-sm text-on-surface-muted">
          No route matched <span className="font-mono text-mono-sm">{route.path}</span>.
        </p>
        <div className="flex gap-gutter-sm">
          <button
            type="button"
            onClick={() => navigate("/chat")}
            className="flex-1 min-h-10 bg-primary hover:bg-primary-hover text-on-primary rounded font-label text-label-sm"
          >
            Customer Chat
          </button>
          <button
            type="button"
            onClick={() => navigate("/ops")}
            className="flex-1 min-h-10 bg-surface hover:bg-surface-muted border border-outline-strong text-on-surface rounded font-label text-label-sm"
          >
            Ops Queue
          </button>
        </div>
      </div>
    </div>
  );
}
