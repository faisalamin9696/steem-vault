/**
 * Password strength heuristics for the master-password UI.
 *
 * This is user guidance only. All cryptographic decisions are made by the Rust
 * backend; nothing here affects key derivation.
 */

export interface PasswordStrength {
  score: number;
  label: "Very weak" | "Weak" | "Fair" | "Strong" | "Very strong";
  checks: {
    minLength: boolean;
    longLength: boolean;
    upper: boolean;
    lower: boolean;
    number: boolean;
    symbol: boolean;
  };
}

export function evaluatePasswordStrength(password: string): PasswordStrength {
  const checks = {
    minLength: password.length >= 12,
    longLength: password.length >= 16,
    upper: /[A-Z]/.test(password),
    lower: /[a-z]/.test(password),
    number: /\d/.test(password),
    symbol: /[^A-Za-z0-9]/.test(password),
  };

  let score = 0;
  if (checks.minLength) score += 2;
  if (checks.longLength) score += 1;
  if (checks.upper) score += 1;
  if (checks.lower) score += 1;
  if (checks.number) score += 1;
  if (checks.symbol) score += 1;

  // Penalise obvious patterns without being too clever.
  if (/^(.)\1+$/.test(password)) score = 0;
  if (/^(password|qwerty|12345|letmein|admin)/i.test(password)) {
    score = Math.min(score, 1);
  }

  const labels: PasswordStrength["label"][] = [
    "Very weak",
    "Weak",
    "Fair",
    "Strong",
    "Very strong",
  ];
  const index = Math.min(4, Math.max(0, Math.ceil(score / 1.6) - 1));

  return { score: Math.min(score, 7), label: labels[index], checks };
}
