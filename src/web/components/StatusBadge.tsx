import type { BadgeTone } from "../format";

interface StatusBadgeProps {
  label: string;
  tone?: BadgeTone;
  icon?: string;
}

export function StatusBadge({ label, tone = "neutral", icon }: StatusBadgeProps) {
  const styleClass =
    tone === "brick"
      ? "bg-surface-brick text-on-surface-brick border-brick"
      : tone === "olive"
        ? "bg-primary-container text-on-primary-container border-primary"
        : "bg-surface text-on-surface border-outline";

  return (
    <span
      className={`inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs border rounded-sm font-label text-label-sm whitespace-nowrap ${styleClass}`}
    >
      {icon && (
        <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
          {icon}
        </span>
      )}
      <span>{label}</span>
    </span>
  );
}
