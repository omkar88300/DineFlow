const ROLE_HOME_PATHS = {
  waiter: "/waiter",
  kitchen: "/kitchen",
  billing: "/billing",
} as const;

const INVALID_SESSION_ERROR_CODES = new Set([
  "bad_jwt",
  "session_expired",
  "session_not_found",
  "refresh_token_not_found",
  "user_not_found",
]);

export type AuthResolutionState =
  | "authenticated"
  | "unauthenticated"
  | "unavailable";

/**
 * Distinguishes a missing/invalid session from an Auth service lookup failure.
 * Only documented session-related Auth codes are treated as unauthenticated;
 * unknown errors remain unavailable so configuration and service failures fail closed.
 */
export function getAuthResolutionState(
  error: unknown,
  user: unknown
): AuthResolutionState {
  if (error !== null && error !== undefined) {
    if (typeof error === "object") {
      const details = error as { code?: unknown; name?: unknown };
      const isInvalidSessionCode =
        typeof details.code === "string" &&
        INVALID_SESSION_ERROR_CODES.has(details.code);
      const isMissingSessionError = details.name === "AuthSessionMissingError";

      if (isInvalidSessionCode || isMissingSessionError) {
        return "unauthenticated";
      }
    }

    return "unavailable";
  }

  return user ? "authenticated" : "unauthenticated";
}

export type StaffResolutionState =
  | "authorized"
  | "unauthorized"
  | "unavailable";

/**
 * Distinguishes a missing/inactive staff record from a database lookup failure.
 */
export function getStaffResolutionState(
  error: unknown,
  staff: { is_active?: unknown } | null | undefined
): StaffResolutionState {
  if (error !== null && error !== undefined) {
    return "unavailable";
  }

  if (!staff || staff.is_active !== true) {
    return "unauthorized";
  }

  return "authorized";
}

/**
 * Returns the redirect path for a staff member who requests a protected route.
 * A null result means the role may continue to the requested path.
 */
export function getStaffRedirectPath(
  role: unknown,
  pathname: string
): string | null {
  if (role === "admin") {
    return null;
  }

  if (
    typeof role !== "string" ||
    !Object.prototype.hasOwnProperty.call(ROLE_HOME_PATHS, role)
  ) {
    return "/login";
  }

  const homePath = ROLE_HOME_PATHS[role as keyof typeof ROLE_HOME_PATHS];

  if (pathname === homePath || pathname.startsWith(\`\${homePath}/\`)) {
    return null;
  }

  return homePath;
}
