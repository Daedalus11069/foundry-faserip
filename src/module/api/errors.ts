/**
 * Structured errors for the FASERIP integration API.
 *
 * Public API functions never throw: every failure is returned as
 * `{ success: false, applied: false, error: { code, message, details } }`.
 * Internally the modules throw {@link ApiError} and the dispatcher converts it.
 */

export const API_ERROR_CODES = {
  /** The request is malformed (missing/invalid field). */
  INVALID_REQUEST: "INVALID_REQUEST",
  /** The API is not ready yet (before the `ready` lifecycle completes). */
  NOT_READY: "NOT_READY",
  /** A UUID did not resolve to a FASERIP actor. */
  ACTOR_NOT_FOUND: "ACTOR_NOT_FOUND",
  /** A UUID resolved, but not to something usable for this operation. */
  TARGET_NOT_FOUND: "TARGET_NOT_FOUND",
  /** The calling user may not perform this operation on this actor. */
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  /** The change needs a GM and none is connected (or socketlib is missing). */
  NO_ACTIVE_GM: "NO_ACTIVE_GM",
  /** requestId was reused with a different payload. */
  REQUEST_ID_CONFLICT: "REQUEST_ID_CONFLICT",
  /** A `faserip.preDamage` handler (or the user) cancelled the operation. */
  CANCELLED: "CANCELLED",
  /** The user cancelled a manual roll entry. */
  ROLL_CANCELLED: "ROLL_CANCELLED",
  /** The named power does not exist on the actor. */
  POWER_NOT_FOUND: "POWER_NOT_FOUND",
  /** The named talent / weapon / armor piece does not exist on the actor. */
  ITEM_NOT_FOUND: "ITEM_NOT_FOUND",
  /** The status id is not a registered status condition. */
  STATUS_NOT_FOUND: "STATUS_NOT_FOUND",
  /** The effect / modifier id does not exist on the actor. */
  EFFECT_NOT_FOUND: "EFFECT_NOT_FOUND",
  /** A native rule blocks the action (stunned, powers negated, ...). */
  ACTION_BLOCKED: "ACTION_BLOCKED",
  /** A combo the native rules do not allow (too long, karma spent out of order). */
  ILLEGAL_COMBO: "ILLEGAL_COMBO",
  /** Not enough of a resource (Mental Points, karma). */
  INSUFFICIENT_RESOURCES: "INSUFFICIENT_RESOURCES",
  /** The operation is not available for this input. */
  NOT_SUPPORTED: "NOT_SUPPORTED",
  /** Unexpected failure while applying the change. */
  INTERNAL_ERROR: "INTERNAL_ERROR"
} as const;

export type ApiErrorCode =
  (typeof API_ERROR_CODES)[keyof typeof API_ERROR_CODES];

export interface ApiErrorInfo {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown> | null;
}

export class ApiError extends Error {
  code: ApiErrorCode;
  details: Record<string, unknown> | null;

  constructor(
    code: ApiErrorCode,
    message: string,
    details?: Record<string, unknown> | null
  ) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.details = details ?? null;
  }

  toInfo(): ApiErrorInfo {
    return { code: this.code, message: this.message, details: this.details };
  }
}

/** Normalise anything thrown into a serialisable {@link ApiErrorInfo}. */
export function toErrorInfo(err: unknown): ApiErrorInfo {
  if (err instanceof ApiError) return err.toInfo();
  if ((err as any)?.message === "Roll cancelled") {
    return {
      code: API_ERROR_CODES.ROLL_CANCELLED,
      message: "The roll was cancelled.",
      details: null
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  console.error("FASERIP API | Unexpected error", err);
  return {
    code: API_ERROR_CODES.INTERNAL_ERROR,
    message,
    details: null
  };
}
