/**
 * Centralized damage application for FASERIP system
 * Handles armor soak, overflow, and updates to healthByForm
 */

import type { FaseripActor } from "../documents";
import { calculateHealth } from "../utils";
import { type ArmorItem, isArmorItem } from "../types/items";
import {
  calculateArmorPiercing,
  type ArmorPiercingResult
} from "./armor-piercing";
import { rollResistance, type ResistanceRollResult } from "./resistance-roll";
import { Rank, RANK_VALUES, DamageType } from "../enums";

/** A single typed damage component of an attack (an attack may carry more than one). */
export interface DamageComponent {
  type: DamageType | string;
  amount: number;
}

export interface SoakSource {
  grantsArmor?: boolean;
  armorTypes?: string[];
  value?: number;
  physicalValue?: number | null;
  magicValue?: number;
  mentalValue?: number;
  typeValues?: Record<string, { value?: number; max?: number }>;
}

/** Whether a power currently provides its armor layer. */
export function isArmorPowerActive(power: {
  grantsArmor?: boolean;
  armorToggle?: boolean;
  armorActive?: boolean;
}): boolean {
  return !!power.grantsArmor && (!power.armorToggle || !!power.armorActive);
}

const hasTypeValues = (source: SoakSource): boolean =>
  !!source.typeValues && Object.keys(source.typeValues).length > 0;

/** Per-type armor soak lookup. Physical falls back to the legacy flat `value`
 * field when not explicitly configured; Magic/Mental have no legacy
 * equivalent and default to 0. Any other damage type (fire, energy, etc.)
 * uses the piece's `typeValues` entry; a legacy piece with no `typeValues`
 * keeps soaking those off the flat `value`, while a piece that configures
 * any type soaks 0 against the types it doesn't list. */
export function getArmorSoak(source: SoakSource, type: DamageType | string): number {
  // Armor-granting powers soak only their listed types, at the power's value
  if (source.grantsArmor) {
    return source.armorTypes?.includes(type as string) ? (source.value ?? 0) : 0;
  }
  if (type === DamageType.Physical) {
    return source.physicalValue ?? source.value ?? 0;
  }
  if (type === DamageType.Magic) {
    return source.magicValue ?? 0;
  }
  if (type === DamageType.Mental) {
    return source.mentalValue ?? 0;
  }
  if (hasTypeValues(source)) {
    return source.typeValues![type]?.value ?? 0;
  }
  return source.value ?? 0;
}

/** Item update key for the soak bucket that `type` reads from. */
export function soakUpdateKey(source: SoakSource, type: DamageType | string): string {
  if (source.grantsArmor) return "system.value";
  if (type === DamageType.Magic) return "system.magicValue";
  if (type === DamageType.Mental) return "system.mentalValue";
  if (type === DamageType.Physical) {
    return source.physicalValue != null
      ? "system.physicalValue"
      : "system.value";
  }
  return hasTypeValues(source)
    ? `system.typeValues.${type}.value`
    : "system.value";
}

/** Reduce the per-type armor field(s) that correspond to `type` by `amount`.
 * Returns the new remaining value for that bucket and whether it hit 0. */
function degradeArmorSoak(
  source: SoakSource,
  type: DamageType | string,
  amount: number
): { newValue: number; destroyed: boolean } {
  const newValue = Math.max(0, getArmorSoak(source, type) - amount);
  if (source.grantsArmor) {
    source.value = newValue;
  } else if (type === DamageType.Magic) {
    source.magicValue = newValue;
  } else if (type === DamageType.Mental) {
    source.mentalValue = newValue;
  } else if (type === DamageType.Physical && source.physicalValue != null) {
    source.physicalValue = newValue;
  } else if (type !== DamageType.Physical && hasTypeValues(source)) {
    source.typeValues![type] = { ...source.typeValues![type], value: newValue };
  } else {
    source.value = newValue;
  }
  return { newValue, destroyed: newValue === 0 };
}

/** Per-type armor maximum, mirroring getArmorSoak's bucket selection. Used
 * when restoring armor so a bucket never exceeds its own cap. */
export function getArmorMax(source: SoakSource & Record<string, any>, type: DamageType | string): number {
  if (source.grantsArmor) {
    return source.armorTypes?.includes(type as string)
      ? (source.maxValue ?? source.value ?? 0)
      : 0;
  }
  if (type === DamageType.Physical) {
    return source.physicalValue != null
      ? (source.physicalMaxValue ?? source.maxValue ?? 0)
      : (source.maxValue ?? 0);
  }
  if (type === DamageType.Magic) return source.magicMaxValue ?? 0;
  if (type === DamageType.Mental) return source.mentalMaxValue ?? 0;
  if (hasTypeValues(source)) return source.typeValues![type]?.max ?? 0;
  return source.maxValue ?? 0;
}

/** Item-relative update path (under `system.`) of the field holding the
 * armor value that soaks `type`. Same bucket selection as soakUpdateKey,
 * without the "system." prefix, so it can also address a power's own fields. */
export function soakFieldPath(source: SoakSource, type: DamageType | string): string {
  return soakUpdateKey(source, type).replace(/^system\./, "");
}

/** Resolve the actor's active form id with the same fallbacks as prepareDerivedData. */
export function resolveCurrentFormId(system: any): string {
  let currentFormId = system.currentFormId;
  if (!currentFormId && system.forms?.length > 0) {
    const primaryForm = system.forms.find((f: any) => f.isPrimary);
    currentFormId = primaryForm ? primaryForm.id : system.forms[0].id;
  }
  return currentFormId || "default";
}

/** One piece of armor in a layer: an equipped armor Item, an armor-granting
 * power, or the Body Armor power. */
export interface ArmorPiece {
  source: SoakSource;
  item?: ArmorItem;
  kind: "item" | "power" | "bodyArmor";
  id: string;
  name: string;
}

/**
 * Group the actor's active armor into layers, outermost first. Pieces sharing
 * a layer add together; Body Armor is the innermost layer. Damage passes outer
 * to inner. Shared by damage application and the integration API so both see
 * exactly the same armor.
 */
export function collectArmorLayers(
  actor: FaseripActor,
  system: any,
  currentFormId: string
): ArmorPiece[][] {
  const bodyArmorPower = (system.powers || []).find(
    (p: any) =>
      p.name.toLowerCase().replace(/[\s_-]+/g, "") === "bodyarmor" &&
      (!p.formIds?.length || p.formIds.includes(currentFormId))
  );

  // Equipped armor items that apply to the active form
  const equippedArmorItems = actor.items.filter(
    (item): item is ArmorItem =>
      isArmorItem(item) &&
      item.system.equipped &&
      (!item.system.formIds?.length ||
        item.system.formIds.includes(currentFormId))
  );

  const layerMap = new Map<number, ArmorPiece[]>();
  for (const item of equippedArmorItems) {
    const layerNo = item.system.layer ?? 1;
    const pieces = layerMap.get(layerNo) ?? [];
    pieces.push({
      source: item.system as any,
      item,
      kind: "item",
      id: item.id ?? "",
      name: item.name ?? "Armor"
    });
    layerMap.set(layerNo, pieces);
  }
  // Armor-granting powers join the layers at their own layer number
  for (const power of system.powers || []) {
    if (
      !isArmorPowerActive(power) ||
      (power.formIds?.length && !power.formIds.includes(currentFormId))
    ) {
      continue;
    }
    const layerNo = power.armorLayer ?? 1;
    const pieces = layerMap.get(layerNo) ?? [];
    pieces.push({
      source: power,
      kind: "power",
      id: power.id,
      name: power.name
    });
    layerMap.set(layerNo, pieces);
  }
  const layers: ArmorPiece[][] = [...layerMap.keys()]
    .sort((a, b) => a - b)
    .map(k => layerMap.get(k)!);
  if (bodyArmorPower) {
    layers.push([
      {
        source: bodyArmorPower,
        kind: "bodyArmor",
        id: bodyArmorPower.id,
        name: bodyArmorPower.name
      }
    ]);
  }
  return layers;
}

const PHYSICAL_DEFENSE_ATTRIBUTES = new Set([
  "fighting",
  "agility",
  "strength",
  "endurance"
]);

/**
 * An actor is unconscious (but not dead) when health is negative but has
 * not yet reached the -20 death threshold.
 */
export function isActorUnconscious(actor: FaseripActor): boolean {
  const health = (actor.system as any)?.resources?.health?.value;
  return typeof health === "number" && health < 0 && health >= -19;
}

export function isPhysicalDefenseAttribute(attribute: string): boolean {
  return PHYSICAL_DEFENSE_ATTRIBUTES.has(attribute.toLowerCase());
}

/** An actor at or below the -20 death threshold. */
export function isActorDead(actor: FaseripActor): boolean {
  const health = (actor.system as any)?.resources?.health?.value;
  return typeof health === "number" && health <= -20;
}

export interface PerTypeDamageResult {
  armorDamage: number;
  overflow: number;
  healthDamage: number;
  newArmorValue: number;
  armorDestroyed: boolean;
  bodyArmorDestroyed: boolean;
  resistanceRollResult?: ResistanceRollResult;
  vulnerabilityPower?: any;
  vulnerabilityIncrease?: number;
  originalDamage?: number;
  piercingResult?: ArmorPiercingResult;
}

export interface DamageApplicationResult {
  /** Per damage-type breakdown, keyed by DamageType value. */
  perType: Record<string, PerTypeDamageResult>;
  healthDamage: number;
  newHealthValue: number;
  armorDestroyed: boolean;
  bodyArmorDestroyed: boolean;

  // Flattened fields for the common single-damage-type case, so existing
  // callers reading a single result don't need to change. Populated from
  // the sole entry in `perType` when there was exactly one component.
  armorDamage?: number;
  newArmorValue?: number;
  resistanceRollResult?: ResistanceRollResult;
  vulnerabilityPower?: any;
  vulnerabilityIncrease?: number;
  originalDamage?: number;
  piercingResult?: ArmorPiercingResult;

  /** @deprecated Use resistanceRollResult instead */
  resistancePower?: any;
  /** @deprecated Use resistanceRollResult.damageResisted instead */
  resistanceReduction?: number;
}

export interface DamageApplicationData {
  reactiveSystem?: any; // Optional reactive system data to modify directly (for sheets)
  actor: FaseripActor; // The real actor (for accessing items collection, or extracting system if reactiveSystem not provided)
  /** Typed damage components - an attack may deal more than one damage type at once. */
  damageComponents?: DamageComponent[];
  /** @deprecated use damageComponents */
  damage?: number;
  /** @deprecated use damageComponents */
  damageType?: string;
  degradingArmorMode?: string; // "none", "full", "per-hit"
  armorPiercing?: string | null; // Armor-piercing rank (optional)
  armorRank?: string; // Target's armor rank (optional)
  hitCount?: number; // Number of hits that contributed to this damage (for per-hit degradation)
  hitDamages?: number[]; // Per-hit damage amounts for cumulative combo damage (single-type path only - see hitDamages/damageComponents note in applyDamageToActor)
  /** Treat the target as unarmored for this application: armor neither soaks nor degrades. */
  bypassArmor?: boolean;
  /** Skip resistance powers (flat reduction + resistance roll) for this application. */
  bypassResistance?: boolean;
  targetArmorOnly?: boolean; // Attack is aimed at armor specifically: ignores armor piercing and always wears armor down; overflow beyond armor's capacity still spills to health
}

/**
 * Apply damage to an actor with armor soak and overflow calculation
 * If reactiveSystem is provided, modifies it directly (for sheets; the scoped persistDeep watchers in ActorSheet.vue persist it)
 * If only actor is provided, modifies actor.system (caller must persist with actor.update)
 * ALWAYS calls item.update() for armor items (Item documents must be updated individually)
 */
export async function applyDamageToActor(
  data: DamageApplicationData
): Promise<DamageApplicationResult> {
  const { actor } = data;
  // A sundering attack always wears armor down, regardless of the world setting
  const degradingArmorMode =
    data.targetArmorOnly &&
    (data.degradingArmorMode ?? "none") === "none"
      ? "full"
      : (data.degradingArmorMode ?? "none");
  // Use reactiveSystem if provided, otherwise extract from actor
  const system = data.reactiveSystem || (actor.system as any);

  // Check for vulnerability powers (house rule)
  const vulnerabilityEnabled =
    game.settings.get("faserip", "vulnerabilityPowers") ?? false;

  // Normalize into typed components. Legacy callers pass damage/damageType;
  // an unset/"none" legacy type is treated as Physical, preserving the old
  // implicit-physical behavior for un-migrated callers.
  const damageComponents: DamageComponent[] =
    data.damageComponents && data.damageComponents.length > 0
      ? data.damageComponents
      : [
          {
            type:
              data.damageType && data.damageType !== "none"
                ? data.damageType
                : DamageType.Physical,
            amount: data.damage ?? 0
          }
        ];

  // Find correct form ID using same fallback logic as prepareDerivedData
  const currentFormId = resolveCurrentFormId(system);

  // Get current health from healthByForm
  const healthByForm = system.healthByForm || {};
  const currentHealth =
    healthByForm[currentFormId] ?? system.resources.health.value ?? 0;

  // Armor layers, outermost first. bypassArmor treats the target as
  // unarmored: nothing soaks and nothing degrades.
  const layers: ArmorPiece[][] = data.bypassArmor
    ? []
    : collectArmorLayers(actor, system, currentFormId);
  const layerSoak = (layer: ArmorPiece[], type: string) =>
    layer.reduce((sum, piece) => sum + getArmorSoak(piece.source, type), 0);

  const perType: Record<string, PerTypeDamageResult> = {};
  let totalHealthDamage = 0;
  let anyArmorDestroyed = false;
  let anyBodyArmorDestroyed = false;

  for (const component of damageComponents) {
    const type = component.type;
    let damage = component.amount;

    // Total armor available against this specific damage type
    const totalArmor = layers.reduce(
      (sum, layer) => sum + layerSoak(layer, type),
      0
    );

    let armorDamage = 0;
    let overflow = 0;
    let armorDestroyed = false;
    let bodyArmorDestroyed = false;
    let resistanceRollResult: ResistanceRollResult | undefined;
    let vulnerabilityPower: any = undefined;
    let vulnerabilityIncrease = 0;
    const originalDamage = damage;
    let piercingResult: ArmorPiercingResult | undefined;

    // Calculate effective armor with piercing. AP rank is a property of the
    // attack as a whole, applied against each type's armor total independently.
    // An attack aimed specifically at armor ignores armor piercing entirely -
    // it's trying to wear the armor down, not bypass it.
    let effectiveArmor = totalArmor;

    if (data.armorPiercing && totalArmor > 0 && !data.targetArmorOnly) {
      piercingResult = calculateArmorPiercing(
        totalArmor,
        data.armorRank as Rank,
        data.armorPiercing as Rank
      );
      effectiveArmor = piercingResult.effectiveArmor;
    }

    // Apply vulnerability if enabled and matching power found
    if (vulnerabilityEnabled && type && type !== "none") {
      vulnerabilityPower = (system.powers || []).find(
        (p: any) =>
          p.vulnerabilityType === type &&
          (!p.formIds?.length || p.formIds.includes(currentFormId))
      );

      if (vulnerabilityPower) {
        // Vulnerability increases damage by configured percentage (house rule)
        const vulnerabilityPercent = game.settings.get(
          "faserip",
          "vulnerabilityDamageIncrease"
        ) as number;
        vulnerabilityIncrease = Math.floor(
          damage * (vulnerabilityPercent / 100)
        );
        damage += vulnerabilityIncrease;
      }
    }

    if (totalArmor > 0) {
      // Armor soaks damage using effective armor after piercing - fully
      // pierced armor (effectiveArmor <= 0) soaks nothing and all damage goes
      // to health, but still degrades below. For cumulative combo damage
      // (single-type only), armor soaks each individual hit separately.
      const hitAmounts =
        damageComponents.length === 1 &&
        data.hitDamages &&
        data.hitDamages.length > 0
          ? data.hitDamages
          : [damage];

      for (const hitDamage of hitAmounts) {
        const soaked = Math.max(0, Math.min(hitDamage, effectiveArmor));
        armorDamage += soaked;
        overflow += hitDamage - soaked;
      }

      // Degrade layer by layer, outermost first. A layer only wears from
      // damage that actually reached it: "full" mode wears by the pre-AP
      // damage the layer would absorb, "per-hit" mode by hitCount (default 1)
      // for every layer the hit reached. Fully-pierced hits still wear armor.
      if (
        (degradingArmorMode === "full" || degradingArmorMode === "per-hit") &&
        Math.min(damage, totalArmor) > 0
      ) {
        let passing = damage;
        for (const layer of layers) {
          if (passing <= 0) break;
          const capacity = layerSoak(layer, type);
          if (capacity <= 0) continue;

          let remainingWear =
            degradingArmorMode === "full"
              ? Math.min(passing, capacity)
              : Math.min(data.hitCount || 1, capacity);

          for (const piece of layer) {
            if (remainingWear <= 0) break;
            const pieceValue = getArmorSoak(piece.source, type);
            const reduction = Math.min(remainingWear, pieceValue);
            if (reduction <= 0) continue;

            const updateKey = soakUpdateKey(piece.source, type);
            const { newValue, destroyed } = degradeArmorSoak(
              piece.source,
              type,
              reduction
            );
            remainingWear -= reduction;

            if (piece.item) {
              await piece.item.update({
                [updateKey]: newValue
              } as Record<string, unknown>);
              if (destroyed) armorDestroyed = true;
            } else if (destroyed) {
              bodyArmorDestroyed = true;
            }
          }
          passing -= capacity;
        }
      }
      // "none" mode: No degradation, armor soaks but keeps full value

      // Check resistance for overflow damage (roll-based system), per type
      if (overflow > 0 && type && type !== "none" && !data.bypassResistance) {
        resistanceRollResult = await rollResistance(
          actor,
          type,
          overflow,
          currentFormId
        );

        if (resistanceRollResult) {
          overflow = resistanceRollResult.finalDamage;
        }
      }
    } else {
      // No armor - check resistance for all damage (roll-based system)
      let actualDamage = damage;

      if (type && type !== "none" && !data.bypassResistance) {
        resistanceRollResult = await rollResistance(
          actor,
          type,
          actualDamage,
          currentFormId
        );

        if (resistanceRollResult) {
          actualDamage = resistanceRollResult.finalDamage;
        }
      }

      overflow = actualDamage;
    }

    const healthDamageForType = Math.max(0, overflow);
    totalHealthDamage += healthDamageForType;
    if (armorDestroyed) anyArmorDestroyed = true;
    if (bodyArmorDestroyed) anyBodyArmorDestroyed = true;

    perType[type] = {
      armorDamage,
      overflow,
      healthDamage: healthDamageForType,
      // Actual armor left after degradation (degradeArmorSoak mutates the
      // in-memory sources). Not totalArmor - armorDamage: per-hit mode
      // degrades by hit count, not by the amount soaked.
      newArmorValue: layers.reduce(
        (sum, layer) => sum + layerSoak(layer, type),
        0
      ),
      armorDestroyed,
      bodyArmorDestroyed,
      resistanceRollResult,
      vulnerabilityPower,
      vulnerabilityIncrease,
      originalDamage,
      piercingResult
    };
  }

  // Update health in healthByForm
  const newHealthValue = Math.max(-20, currentHealth - totalHealthDamage);

  // Ensure healthByForm exists
  if (!system.healthByForm) {
    system.healthByForm = {};
  }
  system.healthByForm[currentFormId] = newHealthValue;

  // Mark actor as dead once health reaches the -20 death threshold
  if (newHealthValue <= -20 && actor) {
    await actor.toggleStatusEffect("dead", { active: true });
  }

  const singleTypeResult =
    damageComponents.length === 1 ? perType[damageComponents[0].type] : undefined;

  const result: DamageApplicationResult = {
    perType,
    healthDamage: totalHealthDamage,
    newHealthValue,
    armorDestroyed: anyArmorDestroyed,
    bodyArmorDestroyed: anyBodyArmorDestroyed,
    // Flattened fields for single-type callers
    armorDamage: singleTypeResult?.armorDamage,
    newArmorValue: singleTypeResult?.newArmorValue,
    resistanceRollResult: singleTypeResult?.resistanceRollResult,
    vulnerabilityPower: singleTypeResult?.vulnerabilityPower,
    vulnerabilityIncrease: singleTypeResult?.vulnerabilityIncrease,
    originalDamage: singleTypeResult?.originalDamage,
    piercingResult: singleTypeResult?.piercingResult,
    // Deprecated fields for backward compatibility
    resistancePower: singleTypeResult?.resistanceRollResult?.resistancePower,
    resistanceReduction:
      singleTypeResult?.resistanceRollResult?.totalDamageResisted
  };

  return result;
}

/**
 * Apply healing to an actor
 * Modifies reactiveSystem.healthByForm directly
 */
export async function applyHealingToActor(
  reactiveSystem: any,
  healAmount: number,
  actor?: FaseripActor
): Promise<number> {
  const system = reactiveSystem;

  // Find correct form ID using same fallback logic as prepareDerivedData
  let currentFormId = system.currentFormId;
  if (!currentFormId && system.forms?.length > 0) {
    const primaryForm = system.forms.find((f: any) => f.isPrimary);
    currentFormId = primaryForm ? primaryForm.id : system.forms[0].id;
  }
  if (!currentFormId) {
    currentFormId = "default";
  }

  // Get current health from healthByForm
  const healthByForm = system.healthByForm || {};
  const currentHealth =
    healthByForm[currentFormId] ?? system.resources?.health?.value ?? 0;

  // Calculate max health from form stats (same as prepareDerivedData)
  const forms = system.forms || [];
  const currentForm =
    forms.find((f: any) => f.id === currentFormId) || forms[0];
  const maxHealth = currentForm ? calculateHealth(currentForm, actor?.type) : 0;

  // Calculate new health (capped at max)
  const newHealthValue = Math.min(maxHealth, currentHealth + healAmount);

  // Ensure healthByForm exists
  if (!system.healthByForm) {
    system.healthByForm = {};
  }
  system.healthByForm[currentFormId] = newHealthValue;

  // Revive actor if healing brought them back above the death threshold
  if (newHealthValue > -20 && actor) {
    await actor.toggleStatusEffect("dead", { active: false });
  }

  return newHealthValue;
}
