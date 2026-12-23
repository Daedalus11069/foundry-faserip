/** Small request-validation helpers; every failure is an INVALID_REQUEST ApiError. */

import { API_ERROR_CODES, ApiError } from "./errors";

function bad(field: string, expectation: string, got: unknown): never {
  throw new ApiError(
    API_ERROR_CODES.INVALID_REQUEST,
    `${field} ${expectation}.`,
    { field, received: got === undefined ? null : (got as any) }
  );
}

export function requireObject(request: unknown, what = "request"): Record<string, any> {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      `The ${what} must be an object.`
    );
  }
  return request as Record<string, any>;
}

export function optString(req: Record<string, any>, field: string): string | undefined {
  const v = req[field];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") bad(field, "must be a string", v);
  return v;
}

export function reqString(req: Record<string, any>, field: string): string {
  const v = optString(req, field);
  if (v === undefined) bad(field, "is required", undefined);
  return v;
}

export function optNumber(
  req: Record<string, any>,
  field: string,
  opts: { min?: number; max?: number; integer?: boolean } = {}
): number | undefined {
  const v = req[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) bad(field, "must be a finite number", v);
  if (opts.integer && !Number.isInteger(v)) bad(field, "must be an integer", v);
  if (opts.min !== undefined && v < opts.min) bad(field, `must be at least ${opts.min}`, v);
  if (opts.max !== undefined && v > opts.max) bad(field, `must be at most ${opts.max}`, v);
  return v;
}

export function reqNumber(
  req: Record<string, any>,
  field: string,
  opts: { min?: number; max?: number; integer?: boolean } = {}
): number {
  const v = optNumber(req, field, opts);
  if (v === undefined) bad(field, "is required", undefined);
  return v;
}

export function optBoolean(req: Record<string, any>, field: string): boolean | undefined {
  const v = req[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") bad(field, "must be a boolean", v);
  return v;
}

export function optEnum<T extends string>(
  req: Record<string, any>,
  field: string,
  choices: readonly T[]
): T | undefined {
  const v = optString(req, field);
  if (v === undefined) return undefined;
  if (!choices.includes(v as T)) bad(field, `must be one of: ${choices.join(", ")}`, v);
  return v as T;
}

export function optStringArray(req: Record<string, any>, field: string): string[] | undefined {
  const v = req[field];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some(x => typeof x !== "string")) {
    bad(field, "must be an array of strings", v);
  }
  return v as string[];
}
