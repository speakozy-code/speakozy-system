import type { Role } from "./types";

export function canAccessFinance(role: Role | null | undefined): boolean {
  return role === "owner";
}

/** Student payment details (status, amount, remaining) — owner and admin. The finance page and income stay owner-only. */
export function canSeeStudentPayments(role: Role | null | undefined): boolean {
  return role === "owner" || role === "admin";
}

export function isMarketingRole(role: unknown): role is "marketer" | "marketing" {
  return role === "marketer" || role === "marketing";
}

export function canAccessMarketingAnalytics(role: Role | null | undefined): boolean {
  return role === "owner" || isMarketingRole(role);
}

/**
 * Minimum password strength we ask for before creating any Firebase Auth account (public sign-up or
 * owner-created). Firebase Auth itself only enforces a 6-character minimum; this is a client-side
 * complement, not a replacement for that server-side check.
 */
export function passwordStrengthError(password: string): string {
  if (password.length < 8) return "كلمة السر لازم تكون 8 حروف/أرقام على الأقل.";
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) return "كلمة السر لازم تحتوي على حروف وأرقام.";
  return "";
}
