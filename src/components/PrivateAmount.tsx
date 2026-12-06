import React, { createContext, useContext } from "react";

/**
 * Balance privacy primitives.
 *
 * Hidden amounts are masked at render time instead of being blurred with CSS.
 * The real value is never painted, so it cannot leak through a screenshot, a
 * screen recording, or the accessibility tree while privacy mode is on.
 *
 * Wrap the authenticated app in `BalancePrivacyProvider` and render every
 * monetary value inside `PrivateAmount`:
 *
 *   <PrivateAmount>{formatNumber(balance, numberFormat, 3)}</PrivateAmount>
 *
 * The mask keeps the layout stable by reserving a fixed number of glyph slots.
 */

const BalancePrivacyContext = createContext(false);

interface BalancePrivacyProviderProps {
  hidden: boolean;
  children: React.ReactNode;
}

export const BalancePrivacyProvider: React.FC<BalancePrivacyProviderProps> = ({
  hidden,
  children,
}) => (
  <BalancePrivacyContext.Provider value={hidden}>
    {children}
  </BalancePrivacyContext.Provider>
);

export const useBalancesHidden = (): boolean =>
  useContext(BalancePrivacyContext);

interface PrivateAmountProps {
  children: React.ReactNode;
  /** Number of mask glyphs to render. Defaults to 6. */
  length?: number;
  /** Glyph used for the mask. Defaults to a bullet. */
  glyph?: string;
  className?: string;
  /** Screen-reader label announced in place of the value. */
  label?: string;
}

export const PrivateAmount: React.FC<PrivateAmountProps> = ({
  children,
  length = 6,
  glyph = "\u2022",
  className,
  label = "Balance hidden",
}) => {
  const hidden = useBalancesHidden();

  if (!hidden) {
    return <>{children}</>;
  }

  return (
    <span
      className={`private-amount${className ? ` ${className}` : ""}`}
      aria-label={label}
      title={label}
    >
      <span aria-hidden="true">{glyph.repeat(length)}</span>
    </span>
  );
};
