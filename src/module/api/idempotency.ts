/**
 * Duplicate-mutation protection.
 *
 * Every mutating API call may carry a `requestId`. The first call with a given
 * (operation, requestId) executes; a repeat with an identical payload returns
 * the first call's result (flagged `duplicate: true`, `applied: false`) without
 * touching the actor again - including a repeat that arrives while the first is
 * still in flight. Reusing a requestId for a *different* payload is an error.
 *
 * Only successful results are remembered, so a failed attempt can be retried
 * with the same id. Entries expire after {@link TTL_MS}.
 *
 * This runs where the change is actually applied (the caller's client for
 * local changes, the GM's client for relayed ones), so it is authoritative.
 */

import { API_ERROR_CODES, ApiError } from "./errors";

const TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 1000;

interface Entry {
  fingerprint: string;
  promise: Promise<any>;
  expiresAt: number;
  settled: boolean;
}

const entries = new Map<string, Entry>();

/** Stable JSON: object keys sorted, so key order never changes the fingerprint. */
function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.keys(v)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = (v as any)[k];
          return acc;
        }, {});
    }
    return v;
  });
}

function prune(now: number): void {
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(key);
  }
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/** Fields that identify the call rather than describe the change. */
const IDENTITY_FIELDS = new Set(["requestId", "origin"]);

export function fingerprintRequest(request: Record<string, unknown>): string {
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(request)) {
    if (!IDENTITY_FIELDS.has(k)) rest[k] = v;
  }
  return stableStringify(rest);
}

/**
 * Run `execute` at most once per (operation, requestId).
 * Without a requestId the call is simply executed.
 */
export async function runOnce<T extends { success: boolean }>(
  operation: string,
  request: Record<string, unknown>,
  execute: () => Promise<T>
): Promise<T & { duplicate?: boolean }> {
  const requestId =
    typeof request.requestId === "string" ? request.requestId : null;
  if (!requestId) return execute();

  const now = Date.now();
  prune(now);
  const key = `${operation}:${requestId}`;
  const fingerprint = fingerprintRequest(request);

  const existing = entries.get(key);
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      throw new ApiError(
        API_ERROR_CODES.REQUEST_ID_CONFLICT,
        `requestId "${requestId}" was already used for a different ${operation} request.`,
        { requestId, operation }
      );
    }
    const first = await existing.promise;
    return {
      ...first,
      applied: false,
      duplicate: true
    };
  }

  const promise = execute();
  const entry: Entry = {
    fingerprint,
    promise,
    expiresAt: now + TTL_MS,
    settled: false
  };
  entries.set(key, entry);
  try {
    const result = await promise;
    entry.settled = true;
    // Only a successful change is remembered; a failure may be retried.
    if (!result.success) entries.delete(key);
    return result;
  } catch (err) {
    entries.delete(key);
    throw err;
  }
}

/** Test/diagnostic helper. */
export function clearIdempotencyCache(): void {
  entries.clear();
}
