/**
 * Status conditions, column-shift ("rank") modifiers and action counters.
 *
 * All of these are native FASERIP ActiveEffects created by
 * applyTemporaryModifier (utils/temp-effects.ts), so the existing round
 * ticking, expiry, trigger-consumption and sheet display all keep working.
 * The API tags each one with `flags.faserip.api = { sourceId, sourceUuid,
 * origin }` so effects from different sources can overlap and be removed
 * independently - an effect is addressed by its `effectId`, or by
 * `sourceId` (+ `statusId` / `attribute`).
 */

import { API_ERROR_CODES, ApiError } from "./errors";
import type { MutationContext, MutationHandler } from "./mutation-types";
import {
  optBoolean,
  optEnum,
  optNumber,
  optString,
  reqNumber,
  reqString
} from "./validate";
import { emitApiHook } from "./hooks";
import { getActionCounters, getEffectiveRanks } from "./state";
import { userOwns } from "./access";
import type { FaseripActor } from "../documents";
import { applyTemporaryModifier } from "../utils/temp-effects";
import { ATTRIBUTE_KEYS, type AttributeKey } from "../utils/stat-debuffs";
import { getStatusLabel } from "../utils/status-mechanics";

interface ApiTag {
  sourceId: string | null;
  sourceUuid: string | null;
  origin: string | null;
  requestId: string | null;
}

export function describeEffect(effect: any) {
  const flags = effect.flags?.faserip ?? {};
  const api: ApiTag | undefined = flags.api;
  const statuses: string[] = Array.from(effect.statuses ?? []);
  const kind: string =
    flags.kind ?? (statuses.length ? "status" : "other");
  return {
    effectId: effect.id as string,
    uuid: effect.uuid as string,
    name: effect.name as string,
    /** "status", "stat" (rank modifier), "damage", "incoming", "dot", "roll", "forcedResult" or "other". */
    kind,
    statusId: (flags.statusId ?? statuses[0] ?? null) as string | null,
    attribute: (flags.attribute ?? null) as string | null,
    chartShift: Number(flags.chartShift ?? 0),
    roundsRemaining: (flags.roundsRemaining ?? null) as number | null,
    indefinite: !!flags.indefinite,
    trigger: (flags.trigger ?? null) as string | null,
    usesRemaining: (flags.usesRemaining ?? null) as number | null,
    disabled: !!effect.disabled,
    /** Who applied it: the API caller's own id, or null for native effects. */
    sourceId: api?.sourceId ?? null,
    sourceUuid: api?.sourceUuid ?? null,
    sourceName: (flags.sourcePowerName ?? null) as string | null,
    origin: api?.origin ?? null,
    /** True when applied through this API (as opposed to native powers / the GM). */
    viaApi: !!api
  };
}

export interface StatusFilter {
  kind?: string;
  statusId?: string;
  sourceId?: string;
  attribute?: string;
}

export function listStatuses(actor: FaseripActor, filter: StatusFilter = {}) {
  return Array.from((actor as any).effects ?? [])
    .filter((e: any) => !!e.flags?.faserip || e.statuses?.size > 0)
    .map(describeEffect)
    .filter(d => {
      if (filter.kind && d.kind !== filter.kind) return false;
      if (filter.statusId && d.statusId !== filter.statusId) return false;
      if (filter.sourceId && d.sourceId !== filter.sourceId) return false;
      if (filter.attribute && d.attribute !== filter.attribute) return false;
      return true;
    });
}

function tag(ctx: MutationContext, req: Record<string, any>): ApiTag {
  return {
    sourceId: optString(req, "sourceId") ?? null,
    sourceUuid: ctx.source?.uuid ?? null,
    origin: optString(req, "origin") ?? null,
    requestId: optString(req, "requestId") ?? null
  };
}

function hookIds(ctx: MutationContext, req: Record<string, any>) {
  return {
    requestId: optString(req, "requestId") ?? null,
    origin: optString(req, "origin") ?? null,
    sourceUuid: ctx.source?.uuid ?? null,
    targetUuid: ctx.target.uuid
  };
}

/** Duration fields shared by statuses and rank modifiers. */
function parseDuration(req: Record<string, any>): { indefinite: boolean; rounds: number } {
  const indefinite = optBoolean(req, "indefinite") ?? false;
  const rounds = optNumber(req, "rounds", { min: 1, integer: true }) ?? 1;
  return { indefinite, rounds };
}

function findExisting(
  actor: FaseripActor,
  match: (flags: any) => boolean,
  sourceId: string | null
): any | null {
  if (!sourceId) return null;
  return (
    Array.from((actor as any).effects ?? []).find((e: any) => {
      const flags = e.flags?.faserip;
      return flags?.api?.sourceId === sourceId && match(flags);
    }) ?? null
  );
}

/** Only the owner of the target may remove effects someone else applied. */
function assertMayRemove(ctx: MutationContext, effect: any): void {
  // @ts-expect-error - Foundry game globals
  const user = game.users?.get(ctx.userId) ?? game.user;
  if (userOwns(user, ctx.target)) return;
  const appliedBy = effect.flags?.faserip?.api?.sourceUuid ?? null;
  if (appliedBy && ctx.source && appliedBy === ctx.source.uuid) return;
  throw new ApiError(
    API_ERROR_CODES.NOT_AUTHORIZED,
    "Only the target's owner, or the source that applied an effect, may remove it.",
    { effectId: effect.id, targetUuid: ctx.target.uuid }
  );
}

/**
 * applyStatus - apply a registered status condition (CONFIG.statusEffects id,
 * e.g. "stun", "prone", "sleep"). With a `sourceId`, re-applying the same
 * status from the same source refreshes that one effect instead of stacking.
 */
export const applyStatus: MutationHandler = {
  policy: "owner-or-source",
  targetField: "targetUuid",
  async run(ctx, req) {
    const { target } = ctx;
    const statusId = reqString(req, "statusId");
    if (!(CONFIG.statusEffects as any[]).some(s => s.id === statusId)) {
      throw new ApiError(
        API_ERROR_CODES.STATUS_NOT_FOUND,
        `"${statusId}" is not a registered status condition.`,
        {
          statusId,
          available: (CONFIG.statusEffects as any[]).map(s => s.id)
        }
      );
    }
    const { indefinite, rounds } = parseDuration(req);
    const api = tag(ctx, req);
    const sourceName = optString(req, "sourceName") ?? api.sourceId ?? "API";

    const existing =
      optBoolean(req, "stack") === true
        ? null
        : findExisting(target, f => f.kind === "status" && f.statusId === statusId, api.sourceId);

    let effect: any;
    let created = false;
    if (existing) {
      await existing.update({
        "flags.faserip.roundsRemaining": indefinite ? 0 : rounds,
        "flags.faserip.indefinite": indefinite,
        "flags.faserip.api": api
      });
      effect = existing;
    } else {
      effect = await applyTemporaryModifier(target, {
        kind: "status",
        chartShift: 0,
        statusId,
        roundsRemaining: rounds,
        indefinite,
        sourceName,
        extraFlags: { api }
      });
      created = true;
    }

    const described = describeEffect(effect);
    emitApiHook("faserip.statusApplied", {
      ...hookIds(ctx, req),
      kind: "status",
      statusId,
      statusLabel: getStatusLabel(statusId),
      effect: described,
      refreshed: !created
    });
    return {
      success: true,
      applied: true,
      error: null,
      ...hookIds(ctx, req),
      statusId,
      statusLabel: getStatusLabel(statusId),
      created,
      refreshed: !created,
      effect: described
    };
  }
};

/**
 * removeStatus - remove status effects. Address one by `effectId`, or all that
 * match `statusId` and/or `sourceId`. Removing nothing is EFFECT_NOT_FOUND.
 */
export const removeStatus: MutationHandler = {
  policy: "owner-or-source",
  targetField: "targetUuid",
  async run(ctx, req) {
    return removeEffects(ctx, req, "status");
  }
};

/** removeRankModifier - remove one temporary column shift (by `effectId`, or `sourceId` [+ `attribute`]). */
export const removeRankModifier: MutationHandler = {
  policy: "owner-or-source",
  targetField: "targetUuid",
  async run(ctx, req) {
    return removeEffects(ctx, req, "stat");
  }
};

async function removeEffects(
  ctx: MutationContext,
  req: Record<string, any>,
  kind: "status" | "stat"
) {
  const { target } = ctx;
  const effectId = optString(req, "effectId") ?? optString(req, "modifierId");
  const statusId = optString(req, "statusId");
  const sourceId = optString(req, "sourceId");
  const attribute = optString(req, "attribute");
  if (!effectId && !sourceId && !(kind === "status" && statusId)) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      kind === "status"
        ? "Give effectId, or statusId and/or sourceId, to say which status to remove."
        : "Give effectId (or modifierId), or sourceId [+ attribute], to say which modifier to remove.",
      { fields: ["effectId", "statusId", "sourceId"] }
    );
  }

  const matches = Array.from((target as any).effects ?? []).filter((e: any) => {
    const flags = e.flags?.faserip;
    if (effectId) return e.id === effectId && (kind === "stat" ? flags?.kind === "stat" : true);
    if (kind === "status") {
      const isStatus = flags?.kind === "status" || e.statuses?.size > 0;
      if (!isStatus) return false;
      if (statusId && !e.statuses?.has?.(statusId)) return false;
      if (sourceId && flags?.api?.sourceId !== sourceId) return false;
      return true;
    }
    return (
      flags?.kind === "stat" &&
      flags?.api?.sourceId === sourceId &&
      (!attribute || flags.attribute === attribute)
    );
  }) as any[];

  if (!matches.length) {
    throw new ApiError(
      API_ERROR_CODES.EFFECT_NOT_FOUND,
      "No matching effect was found on the target.",
      { effectId: effectId ?? null, statusId: statusId ?? null, sourceId: sourceId ?? null }
    );
  }
  for (const effect of matches) assertMayRemove(ctx, effect);

  const removed = matches.map(describeEffect);
  const beforeRanks = kind === "stat" ? getEffectiveRanks(target) : null;
  await target.deleteEmbeddedDocuments(
    "ActiveEffect",
    matches.map(e => e.id)
  );

  emitApiHook("faserip.statusRemoved", {
    ...hookIds(ctx, req),
    kind: kind === "stat" ? "rankModifier" : "status",
    removed
  });
  return {
    success: true,
    applied: true,
    error: null,
    ...hookIds(ctx, req),
    removed,
    ...(kind === "stat"
      ? { effectiveRanks: { before: beforeRanks, after: getEffectiveRanks(target) } }
      : {})
  };
}

/**
 * applyRankModifier - a temporary column shift to one attribute.
 * `chartShift` is signed (negative = worse). Lasts `rounds` combat rounds
 * (default 1) or until removed (`indefinite: true`). `trigger` instead makes
 * it single-use ("nextAttack" | "nextDodge" | "nextAction"), consumed by the
 * next matching roll. With a `sourceId`, re-applying to the same attribute
 * from the same source updates that modifier rather than stacking a second.
 */
export const applyRankModifier: MutationHandler = {
  policy: "owner-or-source",
  targetField: "targetUuid",
  async run(ctx, req) {
    const { target } = ctx;
    const attribute = reqString(req, "attribute").toLowerCase() as AttributeKey;
    if (!ATTRIBUTE_KEYS.includes(attribute)) {
      throw new ApiError(
        API_ERROR_CODES.INVALID_REQUEST,
        `attribute must be one of: ${ATTRIBUTE_KEYS.join(", ")}.`,
        { field: "attribute", received: attribute }
      );
    }
    const chartShift = reqNumber(req, "chartShift", { integer: true });
    if (chartShift === 0) {
      throw new ApiError(API_ERROR_CODES.INVALID_REQUEST, "chartShift must not be 0.", {
        field: "chartShift"
      });
    }
    const trigger = optEnum(req, "trigger", ["nextAttack", "nextDodge", "nextAction"] as const);
    const { indefinite, rounds } = parseDuration(req);
    const api = tag(ctx, req);
    const sourceName = optString(req, "sourceName") ?? api.sourceId ?? "API";
    const before = getEffectiveRanks(target, attribute)[attribute] ?? null;

    const existing =
      optBoolean(req, "stack") === true
        ? null
        : findExisting(
            target,
            f => f.kind === "stat" && f.attribute === attribute && (f.trigger ?? null) === (trigger ?? null),
            api.sourceId
          );

    let effect: any;
    let created = false;
    if (existing) {
      await existing.update({
        "flags.faserip.chartShift": chartShift,
        "flags.faserip.roundsRemaining": indefinite ? 0 : rounds,
        "flags.faserip.indefinite": indefinite,
        "flags.faserip.api": api
      });
      effect = existing;
    } else {
      effect = await applyTemporaryModifier(target, {
        kind: "stat",
        attribute,
        chartShift,
        roundsRemaining: rounds,
        indefinite,
        trigger,
        usesRemaining: optNumber(req, "uses", { min: 1, integer: true }),
        sourceName,
        extraFlags: { api }
      });
      created = true;
    }

    const after = getEffectiveRanks(target, attribute)[attribute] ?? null;
    const described = describeEffect(effect);
    emitApiHook("faserip.statusApplied", {
      ...hookIds(ctx, req),
      kind: "rankModifier",
      attribute,
      chartShift,
      effect: described,
      refreshed: !created,
      effectiveRank: { before, after }
    });
    return {
      success: true,
      applied: true,
      error: null,
      ...hookIds(ctx, req),
      attribute,
      chartShift,
      created,
      refreshed: !created,
      modifier: described,
      /** Effective rank of the attribute before and after (single-use "trigger" modifiers do not change it until consumed). */
      effectiveRank: { before, after }
    };
  }
};

/**
 * setActionCounters - set (`actionsThisTurn`) or adjust (`delta`) the number of
 * attacks the actor has made this turn, which drives the native multiple-action
 * column-shift penalty. Never goes below 0.
 */
export const setActionCounters: MutationHandler = {
  policy: "owner",
  targetField: "actorUuid",
  async run(ctx, req) {
    const { target } = ctx;
    const set = optNumber(req, "actionsThisTurn", { min: 0, integer: true });
    const delta = optNumber(req, "delta", { integer: true });
    if (set === undefined && delta === undefined) {
      throw new ApiError(
        API_ERROR_CODES.INVALID_REQUEST,
        "Give actionsThisTurn (absolute) or delta (relative).",
        { fields: ["actionsThisTurn", "delta"] }
      );
    }
    const before = getActionCounters(target);
    const next = Math.max(
      0,
      set !== undefined ? set : before.actionsThisTurn + (delta ?? 0)
    );
    if (next !== before.actionsThisTurn) {
      await target.update({ "system.actionsThisTurn": next } as any);
    }
    return {
      success: true,
      applied: next !== before.actionsThisTurn,
      error: null,
      requestId: optString(req, "requestId") ?? null,
      actorUuid: target.uuid,
      before,
      after: getActionCounters(target)
    };
  }
};
