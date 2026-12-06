import React from "react";
import { Check } from "lucide-react";

interface RequirementChipProps {
  ok: boolean;
  children: React.ReactNode;
}

/** Compact password requirement pill shared by the lock screen and settings. */
export const RequirementChip: React.FC<RequirementChipProps> = ({
  ok,
  children,
}) => (
  <span className={`requirement-chip${ok ? " ok" : ""}`}>
    {ok ? (
      <Check size={11} strokeWidth={3} aria-hidden="true" />
    ) : (
      <span className="requirement-dot" aria-hidden="true" />
    )}
    <span className="requirement-chip-label">{children}</span>
  </span>
);
