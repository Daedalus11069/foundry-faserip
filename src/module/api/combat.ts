/**
 * applyDamage / applyHealing / modifyArmor.
 *
 * Damage goes through the same pipeline as native combat damage
 * (applyDamageToResolvedActor): per-type armor soak, the world's armor
 * degradation setting, resistance powers, vulnerability, life-link, the
 * healthByForm write and token-bar refresh. Everything here resolves only
 * after the documents have been written.
 */

import { API_ERROR_CODES, ApiError } from "./errors";
import type { MutationContext, MutationHandler } from "./mutation-types";
import {
  optBoolean,
  optEnum,
  optNumber,
  optString,
  reqNumber
} from "./validate";
import { adjustArmor } from "./armor";
import { callPreHook, emitApiHook } from "./hooks";
import {
  HEALTH_MIN,
  getResources,
  snapshotResources,
  totalSoak,
  type ResourceSnapshot
} from "./state";
import { applyDamageToResolvedActor } from "../socket/faserip-socket";
import { resolveCurrentFormId } from "../utils/damage-application";
import { isActorDead, isActorUnconscious } from "../utils/damage-application";
import type { DamageComponent } from "../utils/damage-application";

const DAMAGE_ROUTES = ["normal", "health", "armor"] as const;
type DamageRoute = (typeof DAMAGE_ROUTES)[number];

function brief(s: ResourceSnapshot) {
  return {
    health: s.health,
    healthMax: s.healthMax,
    armor: s.armor,
    armorMax: s.armorMax,
    formId: s.formId
  };
}

function identity(ctx: MutationContext, req: Record<string, any>) {
  return {
    requestId: (req.requestId as string | undefined) ?? null,
    origin: (req.origin as string | undefined) ?? null,
    sourceUuid: ctx.source?.uuid ?? null,
    targetUuid: ctx.target.uuid
  };
}

function parseComponents(req: Record<string, any>): DamageComponent[] | undefined {
  const raw = req.damageComponents;
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      "damageComponents must be a non-empty array of { type, amount }.",
      { field: "damageComponents" }
    );
  }
  return raw.map((c: any, i: number) => {
    if (!c || typeof c.type !== "string" || !c.type) {
      throw new ApiError(
        API_ERROR_CODES.INVALID_REQUEST,
        `damageComponents[${i}].type must be a damage type string.`,
        { field: `damageComponents[${i}].type` }
      );
    }
    if (typeof c.amount !== "number" || !Number.isFinite(c.amount) || c.amount < 0) {
      throw new ApiError(
        API_ERROR_CODES.INVALID_REQUEST,
        `damageComponents[${i}].amount must be a number >= 0.`,
        { field: `damageComponents[${i}].amount` }
      );
    }
    return { type: c.type, amount: Math.floor(c.amount) };
  });
}

/**
 * applyDamage
 *
 * `route`:
 *   - "normal" (default): armor soaks, then resistance, the rest hits Health.
 *   - "health": direct Health damage - armor is ignored and untouched.
 *   - "armor":  armor-only damage - wears armor down, Health is untouched.
 * `bypassArmor: true` is shorthand for route "health".
 */
export const applyDamage: MutationHandler = {
  policy: "owner-or-source",
  targetField: "targetUuid",
  async run(ctx, req) {
    const { target } = ctx;
    const components = parseComponents(req);
    const damageType = optString(req, "damageType") ?? "physical";
    const amount = components
      ? components.reduce((s, c) => s + c.amount, 0)
      : Math.floor(reqNumber(req, "amount", { min: 0 }));
    let route: DamageRoute = optEnum(req, "route", DAMAGE_ROUTES) ?? "normal";
    if (optBoolean(req, "bypassArmor") && route === "normal") route = "health";
    if (route === "armor" && components && components.length > 1) {
      throw new ApiError(
        API_ERROR_CODES.NOT_SUPPORTED,
        'route "armor" supports a single damage type; use one damageComponents entry or amount + damageType.',
        { field: "damageComponents" }
      );
    }
    const bypassResistance = optBoolean(req, "bypassResistance") ?? false;
    const ids = identity(ctx, req);
    const before = snapshotResources(target);
    const soakBefore = totalSoak(target, components?.[0]?.type ?? damageType);

    let healthDamageReported = 0;
    let soaked = 0;
    let resisted = 0;
    let lifeLinkRedirected = 0;
    let breakdown: any[] = [];

    if (route === "armor") {
      const pre = {
        ...ids,
        route,
        amount,
        damageType: components?.[0]?.type ?? damageType,
        damageComponents: components ?? null,
        bypassArmor: false,
        bypassResistance,
        armorPiercing: null as string | null,
        before
      };
      if (!callPreHook("faserip.preDamage", pre)) {
        throw new ApiError(API_ERROR_CODES.CANCELLED, "Cancelled by a faserip.preDamage handler.", { hook: "faserip.preDamage" });
      }
      const armorAmount = Math.max(0, Math.floor(Number(pre.amount) || 0));
      const adjustment = await adjustArmor(target, {
        damageType: pre.damageType,
        operation: "reduce",
        amount: armorAmount
      });
      soaked = adjustment.changed;
      breakdown = [
        {
          type: pre.damageType,
          requested: armorAmount,
          armorSoaked: adjustment.changed,
          resisted: 0,
          healthDamage: 0,
          pieces: adjustment.changes
        }
      ];
      const after = snapshotResources(target);
      emitApiHook("faserip.damageApplied", {
        ...ids,
        route,
        damageType: pre.damageType,
        requestedDamage: amount,
        healthDamage: 0,
        armorDamage: Math.max(0, before.armor - after.armor),
        lifeLinkRedirected: 0,
        before,
        after
      });
      if (before.armor !== after.armor) {
        emitApiHook("faserip.armorChanged", {
          ...ids,
          cause: "damage",
          damageType: pre.damageType,
          changes: adjustment.changes,
          before: before.armor,
          after: after.armor
        });
      }
    } else {
      const outcome = await applyDamageToResolvedActor(target, {
        targetActorId: target.id!,
        targetTokenId: target.token?.id ?? undefined,
        exactActor: true,
        damage: amount,
        damageType,
        damageComponents: components,
        armorPiercing: optString(req, "armorPiercing") ?? null,
        armorRank: optString(req, "armorRank") ?? "",
        hitCount: optNumber(req, "hitCount", { min: 1, integer: true }),
        targetArmorOnly: optBoolean(req, "targetArmorOnly"),
        bypassArmor: route === "health",
        bypassResistance,
        silent: !(optBoolean(req, "showChat") ?? false),
        powerName: optString(req, "label"),
        meta: { ...ids, route }
      });
      if (!outcome) {
        throw new ApiError(
          API_ERROR_CODES.INTERNAL_ERROR,
          "The damage could not be written to the actor."
        );
      }
      if (outcome.cancelled) {
        throw new ApiError(API_ERROR_CODES.CANCELLED, "Cancelled by a faserip.preDamage handler.", { hook: "faserip.preDamage" });
      }
      lifeLinkRedirected = outcome.lifeLinkRedirected ?? 0;
      const perType = Object.entries(outcome.detail?.perType ?? {});
      breakdown = perType.map(([type, r]) => ({
        type,
        requested: r.originalDamage ?? null,
        armorSoaked: r.armorDamage,
        resisted: r.resistanceRollResult?.totalDamageResisted ?? 0,
        healthDamage: r.healthDamage,
        armorDestroyed: r.armorDestroyed,
        bodyArmorDestroyed: r.bodyArmorDestroyed,
        vulnerabilityIncrease: r.vulnerabilityIncrease ?? 0,
        piercing: r.piercingResult ?? null
      }));
      soaked = breakdown.reduce((s, b) => s + b.armorSoaked, 0);
      resisted = breakdown.reduce((s, b) => s + b.resisted, 0);
    }

    const after = snapshotResources(target);
    healthDamageReported = Math.max(0, before.health - after.health);

    return {
      success: true,
      applied: true,
      error: null,
      ...ids,
      route,
      damageType: components?.[0]?.type ?? damageType,
      before: brief(before),
      after: brief(after),
      requestedDamage: amount,
      /** Health actually lost (not counting life-link damage redirected to a partner). */
      healthDamage: healthDamageReported,
      /** Armor value actually lost - 0 when armor degradation is disabled. */
      armorDamage: Math.max(0, before.armor - after.armor),
      /** Damage the target did not take: armor soak + resistance. */
      absorbed: soaked + resisted,
      armorSoaked: soaked,
      resisted,
      lifeLinkRedirected,
      armorSoakBefore: soakBefore,
      breakdown,
      status: {
        unconscious: isActorUnconscious(target),
        dead: isActorDead(target)
      }
    };
  }
};

/**
 * applyHealing - restores Health of the target's *current form*, never above
 * that form's maximum; or (route "armor") restores armor up to each piece's cap.
 */
export const applyHealing: MutationHandler = {
  policy: "owner-or-source",
  targetField: "targetUuid",
  async run(ctx, req) {
    const { target } = ctx;
    const amount = Math.floor(reqNumber(req, "amount", { min: 0 }));
    const route = optEnum(req, "route", ["health", "armor"] as const) ?? "health";
    const ids = identity(ctx, req);
    const before = snapshotResources(target);
    const system = target.system as any;
    const formId = resolveCurrentFormId(system);

    let healed = 0;
    let changes: unknown[] = [];

    if (route === "health") {
      const stored = system.healthByForm?.[formId] ?? before.health;
      const max = system.resources?.health?.max ?? before.healthMax;
      const next = Math.max(HEALTH_MIN, Math.min(Math.max(max, stored), stored + amount));
      if (next !== stored) {
        await target.update({
          system: { healthByForm: { [formId]: next } }
        } as any);
      }
      // Revive once back above the death threshold
      if (next > HEALTH_MIN && (target as any).statuses?.has?.("dead")) {
        await target.toggleStatusEffect("dead", { active: false });
      }
      healed = next - stored;
    } else {
      const damageType = optString(req, "damageType") ?? "physical";
      const adjustment = await adjustArmor(target, {
        damageType,
        operation: "increase",
        amount,
        layer: optNumber(req, "layer", { min: 0, integer: true }),
        pieceId: optString(req, "pieceId")
      });
      healed = adjustment.changed;
      changes = adjustment.changes;
    }

    const after = snapshotResources(target);
    emitApiHook("faserip.healingApplied", {
      ...ids,
      route,
      requestedHealing: amount,
      healed,
      before,
      after
    });
    if (route === "armor" && healed > 0) {
      emitApiHook("faserip.armorChanged", {
        ...ids,
        cause: "healing",
        changes,
        before: before.armor,
        after: after.armor
      });
    }

    return {
      success: true,
      applied: healed > 0,
      error: null,
      ...ids,
      route,
      formId,
      before: brief(before),
      after: brief(after),
      requestedHealing: amount,
      healed,
      /** Healing that could not be used because the target was already at its cap. */
      wasted: amount - healed,
      changes
    };
  }
};

/**
 * modifyArmor - explicit armor changes, independent of the degradation setting.
 *   operation "reduce":   remove `amount` of armor (outermost layer first)
 *   operation "strip":    like reduce; with no `amount`, removes all of it
 *   operation "increase": add `amount`, each piece capped at its own maximum
 * `damageType` (default "physical") selects which armor value is changed;
 * `layer` / `pieceId` narrow it to one layer or piece.
 */
export const modifyArmor: MutationHandler = {
  policy: "owner-or-source",
  targetField: "targetUuid",
  async run(ctx, req) {
    const { target } = ctx;
    const operation = optEnum(req, "operation", ["reduce", "strip", "increase"] as const);
    if (!operation) {
      throw new ApiError(
        API_ERROR_CODES.INVALID_REQUEST,
        'operation is required: "reduce", "strip" or "increase".',
        { field: "operation" }
      );
    }
    const amountGiven = req.amount !== undefined && req.amount !== null;
    if (!amountGiven && operation !== "strip") {
      throw new ApiError(API_ERROR_CODES.INVALID_REQUEST, "amount is required.", { field: "amount" });
    }
    const amount = amountGiven ? Math.floor(reqNumber(req, "amount", { min: 0 })) : null;
    const damageType = optString(req, "damageType") ?? "physical";
    const ids = identity(ctx, req);
    const before = snapshotResources(target);
    const soakBefore = totalSoak(target, damageType);

    const adjustment = await adjustArmor(target, {
      damageType,
      operation: operation === "increase" ? "increase" : "reduce",
      amount,
      layer: optNumber(req, "layer", { min: 0, integer: true }),
      pieceId: optString(req, "pieceId")
    });

    const after = snapshotResources(target);
    const soakAfter = totalSoak(target, damageType);
    if (adjustment.changed > 0) {
      emitApiHook("faserip.armorChanged", {
        ...ids,
        cause: "modifyArmor",
        operation,
        damageType,
        changes: adjustment.changes,
        before: before.armor,
        after: after.armor
      });
    }

    return {
      success: true,
      applied: adjustment.changed > 0,
      error: null,
      ...ids,
      operation,
      damageType,
      before: brief(before),
      after: brief(after),
      /** Armor soaking `damageType`, before and after. */
      soak: { before: soakBefore, after: soakAfter },
      requested: adjustment.requested,
      changed: adjustment.changed,
      changes: adjustment.changes,
      resources: getResources(target)
    };
  }
};
