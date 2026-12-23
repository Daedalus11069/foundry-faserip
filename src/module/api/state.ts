/**
 * Read-only views over actor state for the integration API.
 *
 * Throughout, "persisted" means what is stored in the actor's source data
 * (what survives a reload) and "calculated" means what prepareDerivedData
 * computes from it (what the sheet and token bars show). For Health the two
 * are `system.healthByForm[formId]` and `system.resources.health.value`.
 */

import type { FaseripActor } from "../documents";
import {
  collectArmorLayers,
  getArmorMax,
  getArmorSoak,
  isActorDead,
  isActorUnconscious,
  resolveCurrentFormId
} from "../utils/damage-application";
import { DamageType, Rank, formatRankDisplay, RANK_VALUES } from "../enums";
import {
  ATTRIBUTE_KEYS,
  getEffectiveAttributeData,
  type AttributeKey
} from "../utils/stat-debuffs";
import { stringToRank } from "../utils";

export const HEALTH_MIN = -20;

/** Compact numeric snapshot used in `before` / `after` results and hook payloads. */
export interface ResourceSnapshot {
  health: number;
  healthMax: number;
  armor: number;
  armorMax: number;
  karma: number;
  mentalPoints: number | null;
  formId: string;
}

export function snapshotResources(actor: FaseripActor): ResourceSnapshot {
  const system = actor.system as any;
  const formId = resolveCurrentFormId(system);
  return {
    health: system.resources?.health?.value ?? 0,
    healthMax: system.resources?.health?.max ?? 0,
    armor: system.resources?.armor?.value ?? 0,
    armorMax: system.resources?.armor?.max ?? 0,
    karma: system.resources?.karma?.value ?? 0,
    mentalPoints: system.resources?.mentalPoints?.value ?? null,
    formId
  };
}

/** Armor soak against one damage type, summed across every active layer. */
export function totalSoak(actor: FaseripActor, damageType: string): number {
  const system = actor.system as any;
  const layers = collectArmorLayers(actor, system, resolveCurrentFormId(system));
  return layers.reduce(
    (sum, layer) =>
      sum + layer.reduce((s, piece) => s + getArmorSoak(piece.source, damageType), 0),
    0
  );
}

export function getResources(actor: FaseripActor) {
  const system = actor.system as any;
  const source = (actor as any)._source?.system ?? {};
  const formId = resolveCurrentFormId(system);
  const form = system.forms?.find((f: any) => f.id === formId) ?? null;
  const snap = snapshotResources(actor);

  return {
    actorUuid: actor.uuid,
    name: actor.name,
    formId,
    formName: form?.name ?? null,
    health: {
      /** Calculated: clamped value the sheet and token bars show. */
      value: snap.health,
      max: snap.healthMax,
      min: HEALTH_MIN,
      /** Persisted: what `system.healthByForm[formId]` actually stores (null = never stored, defaults to max). */
      persisted: source.healthByForm?.[formId] ?? null,
      /** Persisted Health of every form, keyed by form id. */
      byForm: { ...(source.healthByForm ?? {}) } as Record<string, number>
    },
    armor: {
      /** Calculated: sum of every active armor layer's flat value (the token bar). */
      value: snap.armor,
      max: snap.armorMax
    },
    karma: snap.karma,
    mentalPoints:
      system.resources?.mentalPoints != null
        ? {
            value: system.resources.mentalPoints.value,
            max: system.resources.mentalPoints.max
          }
        : null,
    status: {
      unconscious: isActorUnconscious(actor),
      dead: isActorDead(actor)
    }
  };
}

export function getDefenses(actor: FaseripActor, damageType?: string) {
  const system = actor.system as any;
  const formId = resolveCurrentFormId(system);
  const layers = collectArmorLayers(actor, system, formId);
  const types: string[] = damageType
    ? [damageType]
    : Object.values(DamageType).filter(t => t !== DamageType.None);

  const soakByType: Record<string, number> = {};
  for (const type of types) {
    soakByType[type] = layers.reduce(
      (sum, layer) =>
        sum + layer.reduce((s, piece) => s + getArmorSoak(piece.source, type), 0),
      0
    );
  }

  const powers: any[] = system.powers ?? [];
  const inForm = (p: any) => !p.formIds?.length || p.formIds.includes(formId);

  return {
    actorUuid: actor.uuid,
    formId,
    degradingArmor: (game.settings.get("faserip", "degradingArmor") as string) ?? "none",
    armor: {
      value: system.resources?.armor?.value ?? 0,
      max: system.resources?.armor?.max ?? 0
    },
    /** Armor soak for each damage type, summed over all layers. */
    soakByType,
    /** Outermost layer first; Body Armor is always innermost. */
    layers: layers.map((pieces, index) => ({
      index,
      pieces: pieces.map(piece => ({
        id: piece.id,
        kind: piece.kind,
        name: piece.name,
        uuid: piece.item?.uuid ?? null,
        soak: Object.fromEntries(
          types.map(type => [
            type,
            { value: getArmorSoak(piece.source, type), max: getArmorMax(piece.source as any, type) }
          ])
        )
      }))
    })),
    resistances: powers
      .filter(p => p.resistanceType && inForm(p))
      .map(p => ({
        powerId: p.id,
        name: p.name,
        damageType: p.resistanceType as string,
        rank: p.rank as string,
        value: p.value as number
      })),
    vulnerabilities: powers
      .filter(p => p.vulnerabilityType && inForm(p))
      .map(p => ({
        powerId: p.id,
        name: p.name,
        damageType: p.vulnerabilityType as string
      }))
  };
}

export function getEffectiveRanks(actor: FaseripActor, attribute?: string) {
  const keys: AttributeKey[] = attribute
    ? [attribute.toLowerCase() as AttributeKey]
    : [...ATTRIBUTE_KEYS];
  const out: Record<string, any> = {};
  for (const key of keys) {
    const data = getEffectiveAttributeData(actor, key);
    if (!data) continue;
    out[key] = {
      /** Calculated: after every active column-shift modifier and status. */
      rank: data.rank,
      rankLabel: formatRankDisplay(data.rank),
      value: data.value,
      /** Persisted: the form's stored rank, before any modifier. */
      baseRank: data.baseRank,
      baseValue: data.baseValue,
      totalShift: data.totalShift,
      modifiers: data.modifiers.map(m => ({
        id: m.id ?? null,
        source: m.sourcePowerName ?? null,
        chartShift: m.chartShift
      }))
    };
  }
  return out;
}

export function getPowersList(actor: FaseripActor) {
  const system = actor.system as any;
  const formId = resolveCurrentFormId(system);
  return ((system.powers ?? []) as any[]).map(p => ({
    id: p.id as string,
    name: p.name as string,
    rank: p.rank as string,
    rankLabel: formatRankDisplay(p.rank as Rank),
    value: (p.value ?? RANK_VALUES[stringToRank(p.rank)] ?? 0) as number,
    category: p.category ?? null,
    description: p.description ?? "",
    activeInCurrentForm: !p.formIds?.length || p.formIds.includes(formId),
    formIds: (p.formIds ?? []) as string[],
    effectType: p.effectType ?? "none",
    attackType: p.attackType ?? "none",
    damageTypes: (p.damageTypes?.length
      ? p.damageTypes
      : p.damageType && p.damageType !== "none"
        ? [p.damageType]
        : []) as string[],
    armorPiercing: p.armorPiercing ?? null,
    mpCost: p.mpCost ?? 0,
    targetType: p.targetType ?? "any",
    multiHit: !!p.multiHit,
    isAura: !!p.isAura,
    grantsArmor: !!p.grantsArmor,
    resistanceType: p.resistanceType ?? null,
    vulnerabilityType: p.vulnerabilityType ?? null,
    hasStatDebuffs: !!p.statDebuffs?.some((e: any) => e.enabled),
    hasDamageBuffs: !!p.damageBuffs?.some((e: any) => e.enabled),
    hasDots: !!p.dots?.some((e: any) => e.enabled),
    hasStatusEffects: !!p.statusEffects?.some((e: any) => e.enabled)
  }));
}

export function getTalentsList(actor: FaseripActor) {
  const system = actor.system as any;
  return ((system.talents ?? []) as any[]).map(t => ({
    id: t.id as string,
    name: t.name as string,
    /** Column shifts the talent grants to rolls it applies to. */
    bonus: (t.bonus ?? 0) as number,
    description: t.description ?? "",
    grantsDualWield: !!t.grantsDualWield
  }));
}

export function getActionCounters(actor: FaseripActor) {
  const system = actor.system as any;
  const actionsThisTurn = Number(system.actionsThisTurn ?? 0);
  const combat = (game as any).combat ?? null;
  return {
    actorUuid: actor.uuid,
    /** Persisted: attacks already taken this turn. */
    actionsThisTurn,
    /** Whether the native column-shift penalty for extra actions is in force (only mid-combat). */
    inCombat: !!combat,
    /** Calculated: column-shift penalty the next single attack would take. */
    nextAttackPenalty: !combat || actionsThisTurn === 0 ? 0 : -(actionsThisTurn + 1),
    exhausted: !!(actor as any).getFlag?.("faserip", "exhaustionStun")
  };
}
