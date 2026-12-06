/** Non-secret user preferences. */

const AUTOLOCK_KEY = "steem_vault_autolock_minutes";
const PREFERENCES_KEY = "steem_vault_preferences";
const LEGACY_THEME_KEY = "steem_theme";

export type ThemeMode = "dark" | "light" | "system";
export type CurrencyCode = "USD" | "SBD";
export type NumberFormat = "comma" | "dot" | "space";

export interface AppPreferences {
  theme: ThemeMode;
  hideBalances: boolean;
  currency: CurrencyCode;
  numberFormat: NumberFormat;
  reduceMotion: boolean;
}

export const DEFAULT_PREFERENCES: AppPreferences = {
  theme: "dark",
  hideBalances: false,
  currency: "USD",
  numberFormat: "comma",
  reduceMotion: false,
};

function isTheme(value: unknown): value is ThemeMode {
  return value === "dark" || value === "light" || value === "system";
}

function isCurrency(value: unknown): value is CurrencyCode {
  return value === "USD" || value === "SBD";
}

function isNumberFormat(value: unknown): value is NumberFormat {
  return value === "comma" || value === "dot" || value === "space";
}

function readLegacyTheme(): ThemeMode {
  try {
    const stored = localStorage.getItem(LEGACY_THEME_KEY);
    if (stored === "dark" || stored === "light") return stored;
  } catch {
    // Storage may be unavailable.
  }
  return DEFAULT_PREFERENCES.theme;
}

export function getPreferences(): AppPreferences {
  try {
    const raw = localStorage.getItem(PREFERENCES_KEY);
    if (!raw) {
      return { ...DEFAULT_PREFERENCES, theme: readLegacyTheme() };
    }
    const parsed = JSON.parse(raw) as Partial<AppPreferences> | null;
    if (!parsed || typeof parsed !== "object") {
      return { ...DEFAULT_PREFERENCES, theme: readLegacyTheme() };
    }
    return {
      theme: isTheme(parsed.theme) ? parsed.theme : readLegacyTheme(),
      hideBalances: Boolean(parsed.hideBalances),
      currency: isCurrency(parsed.currency)
        ? parsed.currency
        : DEFAULT_PREFERENCES.currency,
      numberFormat: isNumberFormat(parsed.numberFormat)
        ? parsed.numberFormat
        : DEFAULT_PREFERENCES.numberFormat,
      reduceMotion: Boolean(parsed.reduceMotion),
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

export function savePreferences(preferences: AppPreferences): void {
  try {
    localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
    localStorage.setItem(LEGACY_THEME_KEY, preferences.theme);
  } catch {
    // Preference persistence is best-effort.
  }
}

export function getAutoLockMinutes(): number {
  try {
    const raw = Number(localStorage.getItem(AUTOLOCK_KEY));
    if (Number.isFinite(raw) && raw >= 1 && raw <= 60) return Math.floor(raw);
  } catch {
    // Storage may be unavailable.
  }
  return 5;
}

export function setAutoLockMinutes(minutes: number): void {
  const safe = Math.min(60, Math.max(1, Math.floor(minutes)));
  try {
    localStorage.setItem(AUTOLOCK_KEY, String(safe));
  } catch {
    // Preference persistence is best-effort.
  }
}
