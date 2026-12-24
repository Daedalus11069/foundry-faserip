/**
 * Combat Flow System
 * Handles attack/defense interactions with proper sequencing
 */

import type { FaseripActor } from "../documents";
import { FaseripRoll } from "../rolling/FaseripRoll";
import {
  requestDefenseResponse,
  requestDamageApplication,
  requestCounterAttackResponse,
  requestStatDebuffApplication,
  requestDamageBuffApplication,
  requestDotApplication,
  requestStatusEffectApplication
} from "../socket/faserip-socket";
import { showActionOptionsDialog } from "../applications/dialog-utils";
import {
  type Rank,
  RollResult,
  applyChartShift,
  formatRankDisplay,
  RANK_VALUES
} from "../enums";
import { type ArmorItem, isArmorItem } from "../types/items";
import { createRoll } from "../utils/manual-roll-handler";
import { getCharmanService } from "../charman-service";
import {
  getAttackerTokenDocument,
  getLinkedTokenDocuments
} from "../utils/linked-tokens";
import { getActionsThisTurn } from "../utils/turn-actions-tracker";
import {
  applyHealingToActor,
  isActorDead,
  isActorUnconscious,
  isArmorPowerActive,
  isPhysicalDefenseAttribute,
  type DamageComponent
} from "../utils/damage-application";
import { isPowersNegated } from "../utils/power-negation";
import {
  cannotPhysicallyDefend,
  getActionBlockReason,
  getIncomingAttackStatusShift
} from "../utils/status-mechanics";
import { getPowerAuraDamageShift } from "../utils/power-aura";
import {
  getEffectiveAttributeData,
  getStatDebuffShiftForResult,
  getDamageBuffShiftForResult,
  type AttributeKey
} from "../utils/stat-debuffs";
import type {
  PowerStatDebuffData,
  PowerDamageDebuffData,
  PowerDotData,
  PowerStatusEffectData,
  WeaponAreaOfEffectData
} from "../types/actor-system";
import {
  placeAreaOfEffectOnHit,
  getWeaponAreaEffectDamageShift,
  rollEntryDuration
} from "../utils/area-of-effect";
import {
  getActiveDamageModifierEffects,
  sumChartShift,
  snapshotTemporaryModifiers,
  consumeIncomingAttackModifiers
} from "../utils/temp-effects";

/**
 * Data for an attack attempt
 */
export interface AttackData {
  attacker: FaseripActor;
  attackerToken?: Token;
  targets?: Token[]; // Optional: Explicit targets (for counter attacks, auto-targeting)
  attackAttribute: "fighting" | "agility" | "psyche" | "strength";
  attackType: "melee" | "ranged" | "thrown" | "psyche" | "strength";
  effectType?: "none" | "damage" | "heal-health" | "heal-armor"; // What effect this power has
  powerName?: string;
  powerRank?: Rank; // Base rank of the attacking power
  damageRoll?: string; // Optional: For house rules only - FASERIP uses result colors, not damage rolls
  damageType?: string; // Type of damage (fire, cold, etc.) - single-type callers
  damageTypes?: string[]; // Multiple simultaneous damage types (e.g. a weapon/power dealing both Physical and Magic in one hit) - each receives the full rolled damage amount, soaked independently. Falls back to damageType/Physical when unset. Combo/deferred cumulative damage only honors the first entry (see deferDamageApplication below).
  armorPiercing?: string | null; // Armor-piercing rank (optional)
  targetArmorOnly?: boolean; // Optional: Attack is aimed specifically at the target's armor, ignoring armor piercing and dealing no overflow damage to health
  leechPercent?: number; // Optional: Life-link/leech - % of health damage dealt that heals the attacker
  talentNames?: string[]; // Optional: Talent names that apply to this attack
  talentCS?: number; // Optional: Column shift bonus from talents
  karmaColumnShifts?: number; // Optional: Pre-determined karma column shifts (from combo dialog)
  karmaResultShift?: number; // Optional: Pre-determined karma result shifts (from combo dialog)
  manualChartShift?: number; // Optional: Manual chart shift modifier (from combo dialog)
  damageRankBump?: number; // Optional: Global damage rank bump modifier (from combo dialog)
  perAttackKarma?: { damageRankShift: number; damageBonus: number }; // Optional: Per-attack damage karma for this specific attack
  comboIndex?: number; // Optional: Current attack number in combo (1-based)
  comboTotal?: number; // Optional: Total number of attacks in combo
  actionsBeforeThisCombo?: number; // Attacks already taken this turn before this combo started
  multiHit?: boolean; // True for AoE/multi-target powers (one roll, no combo penalty)
  statDebuffs?: PowerStatDebuffData[]; // Optional temporary stat debuffs to apply on hit
  damageBuffs?: PowerDamageDebuffData[]; // Optional temporary damage buffs/debuffs to apply on hit
  dots?: PowerDotData[]; // Optional damage-over-time effects to apply on hit
  statusEffects?: PowerStatusEffectData[]; // Optional Foundry status conditions (sleep, stun, prone, etc.) to apply on hit
  areaOfEffect?: WeaponAreaOfEffectData; // Optional region template placed centered on the target on hit
  attackRankOverride?: { rank: Rank; value: number }; // Roll this rank/value instead of the attack attribute (e.g. a power rolling its own rank)
  resolveTargetsAfterRoll?: (roll: FaseripRoll) => Promise<Token[]>; // Remote-placed areas: the attack is rolled with no targets, then this decides where the area lands (the roll can scatter it) and returns whoever is inside
  deferDamageApplication?: boolean; // True to accumulate damage without applying (for cumulative combo damage)
  comboBotchCount?: number; // Optional: Number of botches so far in this combo (for cumulative penalty)
  linkedMirror?: boolean; // Internal: this attack is a linked token repeating a partner's attack - never mirrors further
  linkState?: { rolled: boolean }; // Internal: set once an attack roll was actually made, so a cancelled dialog doesn't trigger linked token attacks
}

/**
 * Pending damage data for cumulative combo attacks
 */
export interface PendingDamage {
  targetActorId: string;
  targetTokenId: string;
  targetName: string;
  totalDamage: number;
  damageType?: string;
  armorPiercing?: string | null;
  armorRank?: string;
  targetArmorOnly?: boolean;
  leechPercent?: number;
  powerName?: string;
  hits: Array<{
    damage: number;
    powerName?: string;
    comboIndex: number;
  }>;
}

/**
 * Result from executeCombatAttack with optional pending damage
 */
export interface CombatAttackResult {
  attackRollTotal: number | null;
  pendingDamages?: PendingDamage[]; // Accumulated damage if deferDamageApplication was true
  comboBotchCount: number; // Number of botches that have occurred in this combo
}

/**
 * FASERIP-specific chat message flags for combat messages
 */
interface FaseripCombatFlags {
  combatMessage: boolean;
  damageMessage: boolean;
  targetId: string;
  damage: number;
  baseRank: Rank;
  reducedRank: Rank;
  attackTier: number;
  defenseTier: number;
  rankReduction: number;
  attackRoll: number;
  defenseRoll: number | null;
  resultText: string;
  resultClass: string;
  powerName?: string;
  damageType?: string;
}

/**
 * FASERIP-specific chat message flags for deprecated damage roll messages (house rules)
 */
interface FaseripDamageRollFlags {
  damageRoll: boolean;
  targetId: string;
  damageType?: string;
}

/**
 * Result of damage calculation
 */
interface DamageResult {
  damage: number;
  baseRank: Rank;
  reducedRank: Rank;
  attackTier: number;
  defenseTier: number;
  rankReduction: number;
  formula: string;
  description: string;
  bonusRoll?: Roll; // The 3d6 or 5d10 roll for Red/Ultimate results
}

interface AppliedStatDebuffResult {
  attribute: string;
  chartShift: number;
  roundsRemaining: number;
  durationFormula: string;
}

interface AppliedDamageBuffResult {
  chartShift: number;
  roundsRemaining: number;
  durationFormula: string;
}

interface AppliedDotResult {
  dotRank: string;
  armorPiercing?: string | null;
  roundsRemaining: number;
  durationFormula: string;
}

interface AppliedStatusEffectResult {
  statusId: string;
  statusLabel: string;
  roundsRemaining: number;
  indefinite: boolean;
  durationFormula: string;
}

function getStatModifierLabel(chartShift: number): string {
  if (chartShift > 0) {
    return "Buff applied";
  }

  if (chartShift < 0) {
    return "Debuff applied";
  }

  return "Modifier applied";
}

function getStatModifierStyle(chartShift: number): {
  background: string;
  color: string;
} {
  if (chartShift > 0) {
    return {
      background: "#dcfce7",
      color: "#166534"
    };
  }

  if (chartShift < 0) {
    return {
      background: "#e0e7ff",
      color: "#3730a3"
    };
  }

  return {
    background: "#f3f4f6",
    color: "#374151"
  };
}

function buildStatModifierHtml(
  applied: AppliedStatDebuffResult,
  margin = "margin: 0.25rem 0;"
): string {
  const style = getStatModifierStyle(applied.chartShift);
  return `<div style="font-size: 0.8rem; background: ${style.background}; color: ${style.color}; padding: 0.25rem 0.5rem; border-radius: 3px; ${margin}">${getStatModifierLabel(applied.chartShift)}: <strong>${applied.chartShift > 0 ? "+" : ""}${applied.chartShift} CS ${applied.attribute}</strong> for <strong>${applied.roundsRemaining}</strong> rounds (${applied.durationFormula})</div>`;
}

function buildDamageModifierHtml(
  applied: AppliedDamageBuffResult,
  margin = "margin: 0.25rem 0;"
): string {
  const style = getStatModifierStyle(applied.chartShift);
  return `<div style="font-size: 0.8rem; background: ${style.background}; color: ${style.color}; padding: 0.25rem 0.5rem; border-radius: 3px; ${margin}">${getStatModifierLabel(applied.chartShift)}: <strong>${applied.chartShift > 0 ? "+" : ""}${applied.chartShift} CS Damage</strong> for <strong>${applied.roundsRemaining}</strong> rounds (${applied.durationFormula})</div>`;
}

function buildStatusEffectHtml(
  applied: AppliedStatusEffectResult,
  margin = "margin: 0.25rem 0;"
): string {
  const durationText = applied.indefinite
    ? "until removed"
    : `for <strong>${applied.roundsRemaining}</strong> rounds (${applied.durationFormula})`;
  return `<div style="font-size: 0.8rem; background: #ede9fe; color: #5b21b6; padding: 0.25rem 0.5rem; border-radius: 3px; ${margin}">Status applied: <strong>${applied.statusLabel}</strong> ${durationText}</div>`;
}

/**
 * Life-link/leech: heal the attacker for a percentage of the health damage
 * actually dealt to the target (armor soak/resistance already applied).
 * Runs on the attacker's own client (executeCombatAttack is always invoked
 * by the attacking user), so the attacker's actor can be updated directly.
 * Only heals health - never restores karma.
 */
async function applyLeechHealing(
  attacker: FaseripActor,
  healthDamageDealt: number,
  leechPercent: number | undefined
): Promise<number> {
  if (!leechPercent || leechPercent <= 0 || healthDamageDealt <= 0) {
    return 0;
  }

  const healAmount = Math.round(healthDamageDealt * (leechPercent / 100));
  if (healAmount <= 0) {
    return 0;
  }

  const system = foundry.utils.deepClone(attacker.system) as any;
  const newHealthValue = await applyHealingToActor(system, healAmount, attacker);

  await attacker.update({
    "system.healthByForm": system.healthByForm
  } as Record<string, unknown>);

  void newHealthValue;
  return healAmount;
}

export async function applyHitDamageBuff(
  targetActor: FaseripActor,
  targetTokenId: string,
  damageBuff: PowerDamageDebuffData | null | undefined,
  attackData: Partial<AttackData>,
  resolved:
    | { chartShift: number; indefinite: boolean; roundsRemaining: number; roll?: Roll }
    | null
    | undefined
): Promise<AppliedDamageBuffResult | null> {
  if (!damageBuff?.enabled || !resolved || resolved.chartShift === 0) {
    return null;
  }

  const { chartShift, roundsRemaining, roll } = resolved;
  const durationFormula = damageBuff.durationFormula?.trim() || "1d3";

  if (roll) {
    await roll.toMessage({
      speaker: ChatMessage.getSpeaker({ actor: targetActor }),
      flavor: `<strong>${attackData.powerName || "Damage Buff"}</strong> Duration Roll (${durationFormula})`
    });
  }

  const sourceName = attackData.powerName || "Unknown Source";

  const applied = await requestDamageBuffApplication(targetActor, {
    targetActorId: targetActor.id!,
    targetTokenId,
    chartShift,
    roundsRemaining,
    sourcePowerId: attackData.powerName,
    sourcePowerName: sourceName,
    durationFormula,
    combatId: (game as any).combat?.id ?? null
  });

  if (!applied) {
    return null;
  }

  return {
    chartShift,
    roundsRemaining,
    durationFormula
  };
}

export async function applyHitStatDebuff(
  targetActor: FaseripActor,
  targetTokenId: string,
  statDebuff: PowerStatDebuffData | null | undefined,
  attackData: Partial<AttackData>,
  resolved:
    | { chartShift: number; indefinite: boolean; roundsRemaining: number; roll?: Roll }
    | null
    | undefined
): Promise<AppliedStatDebuffResult | null> {
  if (!statDebuff?.enabled || !resolved || resolved.chartShift === 0) {
    return null;
  }

  const { chartShift, roundsRemaining, roll } = resolved;
  const durationFormula = statDebuff.durationFormula?.trim() || "1d3";

  if (roll) {
    await roll.toMessage({
      speaker: ChatMessage.getSpeaker({ actor: targetActor }),
      flavor: `<strong>${attackData.powerName || "Stat Debuff"}</strong> Duration Roll (${durationFormula})`
    });
  }

  const applied = await requestStatDebuffApplication(targetActor, {
    targetActorId: targetActor.id!,
    targetTokenId,
    attribute: statDebuff.attribute,
    chartShift,
    roundsRemaining,
    sourcePowerId: attackData.powerName,
    sourcePowerName: attackData.powerName,
    durationFormula,
    combatId: (game as any).combat?.id ?? null
  });

  if (!applied) {
    return null;
  }

  return {
    attribute: statDebuff.attribute,
    chartShift,
    roundsRemaining,
    durationFormula
  };
}

export async function applyHitDamageOverTime(
  targetActor: FaseripActor,
  targetTokenId: string,
  dot: PowerDotData | null | undefined,
  attackData: Partial<AttackData>,
  /**
   * The actual damage this attack dealt (post chart-shift reduction and
   * tier formula), when a DoT rank isn't explicitly configured on the
   * power/weapon - "damage at rank according to the original roll" means
   * the roll's own final damage, not the power's unreduced base rank.
   * Omitted on paths with no attack/defense damage roll (e.g. effectType
   * "none" automatic powers), where the configured/base rank is used as-is.
   */
  rolledDamage?: number
): Promise<AppliedDotResult | null> {
  if (!dot?.enabled) {
    return null;
  }

  const explicitDotRank = dot.rank?.trim();
  const dotRank = explicitDotRank || attackData.powerRank;
  if (!dotRank) {
    return null;
  }

  // Use the roll's actual final damage unless the power/weapon pins the DoT
  // to a specific rank regardless of how the triggering attack resolved.
  const dotDamage =
    !explicitDotRank && rolledDamage !== undefined && rolledDamage > 0
      ? rolledDamage
      : undefined;

  const indefinite = dot.durationFormula?.trim() === "indefinite";
  const durationFormula = indefinite
    ? "indefinite"
    : dot.durationFormula?.trim() || "1d3";

  let roundsRemaining = 0;
  if (!indefinite) {
    // Use simple Roll.create for duration (don't use createRoll - it triggers critical botch table on low rolls)
    const durationRoll = Roll.create(durationFormula);
    await durationRoll.evaluate();

    await durationRoll.toMessage({
      speaker: ChatMessage.getSpeaker({ actor: targetActor }),
      flavor: `<strong>${attackData.powerName || "Damage Over Time"}</strong> Duration Roll (${durationFormula})`
    });

    roundsRemaining = Math.max(1, Math.floor(Number(durationRoll.total || 0)));
  }

  const sourceName = attackData.powerName || "Unknown Source";

  const applied = await requestDotApplication(targetActor, {
    targetActorId: targetActor.id!,
    targetTokenId,
    dotRank,
    dotDamage,
    armorPiercing: dot.armorPiercing || null,
    roundsRemaining,
    indefinite,
    casterActorId: attackData.attacker?.id ?? null,
    sourcePowerId: attackData.powerName,
    sourcePowerName: sourceName,
    durationFormula,
    combatId: (game as any).combat?.id ?? null
  });

  if (!applied) {
    return null;
  }

  return {
    dotRank,
    armorPiercing: dot.armorPiercing || null,
    roundsRemaining,
    durationFormula
  };
}

export async function applyHitStatusEffect(
  targetActor: FaseripActor,
  targetTokenId: string,
  statusEffect: PowerStatusEffectData | null | undefined,
  attackData: Partial<AttackData>
): Promise<AppliedStatusEffectResult | null> {
  if (!statusEffect?.enabled || !statusEffect.statusId) {
    return null;
  }

  const durationFormula = statusEffect.durationFormula?.trim() || "1d3";
  const duration = await rollEntryDuration(durationFormula);

  if (duration.roll) {
    await duration.roll.toMessage({
      speaker: ChatMessage.getSpeaker({ actor: targetActor }),
      flavor: `<strong>${attackData.powerName || "Status Effect"}</strong> Duration Roll (${durationFormula})`
    });
  }

  const sourceName = attackData.powerName || "Unknown Source";

  const applied = await requestStatusEffectApplication(targetActor, {
    targetActorId: targetActor.id!,
    targetTokenId,
    statusId: statusEffect.statusId,
    roundsRemaining: duration.roundsRemaining,
    indefinite: duration.indefinite,
    sourcePowerId: attackData.powerName,
    sourcePowerName: sourceName,
    durationFormula,
    combatId: (game as any).combat?.id ?? null
  });

  if (!applied) {
    return null;
  }

  const statusConfig = (CONFIG.statusEffects as any[]).find(
    s => s.id === statusEffect.statusId
  );
  const statusLabel =
    (typeof statusConfig?.name === "string"
      ? ((game as any).i18n?.localize(statusConfig.name) ?? statusConfig.name)
      : statusEffect.statusId) || statusEffect.statusId;

  return {
    statusId: statusEffect.statusId,
    statusLabel,
    roundsRemaining: duration.roundsRemaining,
    indefinite: duration.indefinite,
    durationFormula
  };
}

/**
 * Get the tier value from a roll result
 * White = 0 (failure), Green = 1, Yellow = 2, Red = 3, Ultimate (100) = 4
 */
function getResultTier(roll: FaseripRoll): number {
  const rollValue = roll.roll.total || 0;

  // Ultimate critical (rolling 100)
  if (rollValue === 100) {
    return 4;
  }

  // Check result color
  switch (roll.result) {
    case RollResult.Red:
      return 3;
    case RollResult.Yellow:
      return 2;
    case RollResult.Green:
      return 1;
    case RollResult.White:
    default:
      return 0;
  }
}

/**
 * Get background and text colors for a result class
 * Used for dynamically coloring Attack/Defense boxes in combat messages
 */
function getResultColors(resultClass: string): {
  background: string;
  color: string;
} {
  switch (resultClass) {
    case "fsr-roll-perfect":
      return { background: "#ffd700", color: "#7c2d12" }; // Gold background, dark brown text
    case "fsr-roll-red":
      return { background: "#dc2626", color: "#fecaca" }; // Red background, light red text
    case "fsr-roll-yellow":
      return { background: "#fbbf24", color: "#78350f" }; // Yellow background, dark yellow text
    case "fsr-roll-green":
      return { background: "#22c55e", color: "#dcfce7" }; // Green background, light green text
    case "fsr-roll-botch":
      return { background: "#991b1b", color: "#fca5a5" }; // Dark red background, light red text
    case "fsr-roll-ultimate-botch":
    case "fsr-roll-white":
    default:
      return { background: "#6b7280", color: "#f3f4f6" }; // Gray background, light gray text
  }
}

/**
 * Calculate damage using hybrid system:
 * - SPECIAL RULES (bypass normal calculation - handled in executeCombatAttack):
 *   - Ultimate (100) ALWAYS TRUMPS: 100 attack beats Red defense, 100 defense beats Red attack
 *   - Ultimate vs Ultimate: Defense wins + counter (melee attacks only)
 *   - Red defense (not 100): Complete defense + counter against non-100 attacks (melee attacks only)
 * - Failed defense (tier 0): No rank reduction, attack at full power
 * - Ultimate botch defense: Attack gets +2 CS bonus (catastrophic failure)
 * - Successful defense (Green/Yellow): Rank reduction = 1 + tier difference
 *   - Base: 1 CS for any successful defense
 *   - Additional: (defense tier - attack tier) if defender did better
 *   - Examples: Same tier = 1 CS, defense 1 tier better = 2 CS
 * - Tier-specific damage formulas (for attack rolls):
 *   - White (tier 0): base ÷ 4 (quarter damage)
 *   - Green (tier 1): base ÷ 2 (half damage)
 *   - Yellow (tier 2): base (full damage)
 *   - Red (tier 3): base + 3d6 (critical damage)
 *   - Ultimate (100): base + 5d10 (ultimate damage)
 * @param preRolledBonus - Optional pre-rolled bonus (for AOE attacks to use same bonus for all targets)
 * @returns DamageResult with bonusRoll set to null if preRolledBonus was used (to avoid re-displaying)
 */
async function calculateDamage(
  attackRoll: FaseripRoll,
  defenseRoll: FaseripRoll | null,
  powerRank: Rank,
  isUltimateBotch: boolean = false,
  preRolledBonus?: Roll
): Promise<DamageResult> {
  const attackTier = getResultTier(attackRoll);
  const defenseTier = defenseRoll ? getResultTier(defenseRoll) : 0;

  // Ultimate botch on defense - attack gets +2 CS bonus (catastrophic failure)
  let botchBonus = 0;
  if (isUltimateBotch) {
    botchBonus = 2;
  }

  // Calculate rank reduction
  // Failed defense (tier 0) means no reduction; successful defense reduces based on tier difference
  let rankReduction = 0;
  if (defenseTier > 0) {
    // Base reduction: 1 CS for any successful defense
    // Additional reduction: how much better the defender did than the attacker
    const tierDifference = Math.max(0, defenseTier - attackTier);
    rankReduction = 1 + tierDifference;
  }

  // Apply chart shifts to reduce base rank
  // Note: botchBonus increases attack power, so it's added (not subtracted)
  const reducedRank = applyChartShift(powerRank, botchBonus - rankReduction);
  const reducedValue = RANK_VALUES[reducedRank];

  let damage = 0;
  let formula = "";
  let description = "";
  let bonusRoll: Roll | undefined | null = undefined;

  // Apply tier-specific damage formula to reduced base
  const rollValue = attackRoll.roll.total || 0;

  if (rollValue === 100) {
    // Ultimate: reduced base + 5d10
    // Use pre-rolled bonus if provided (for AOE attacks), otherwise roll new
    if (preRolledBonus) {
      bonusRoll = preRolledBonus;
    } else {
      bonusRoll = await createRoll("5d10", "Ultimate Damage Bonus", "d10");
      if (!bonusRoll) {
        // User cancelled, use 0 bonus
        bonusRoll = await Roll.create("0");
        await bonusRoll.evaluate();
      }
    }
    const bonus = bonusRoll.total || 0;
    damage = reducedValue + bonus;
    formula = `${reducedValue} + 5d10 = ${bonus}`;
    description = `Ultimate Critical! ${formatRankDisplay(reducedRank)} base + 5d10`;
  } else {
    switch (attackRoll.result) {
      case RollResult.Red:
        // Red: reduced base + 3d6
        // Use pre-rolled bonus if provided (for AOE attacks), otherwise roll new
        if (preRolledBonus) {
          bonusRoll = preRolledBonus;
        } else {
          bonusRoll = await createRoll("3d6", "Critical Damage Bonus", "d6");
          if (!bonusRoll) {
            // User cancelled, use 0 bonus
            bonusRoll = await Roll.create("0");
            await bonusRoll.evaluate();
          }
        }
        const redBonus = bonusRoll.total || 0;
        damage = reducedValue + redBonus;
        formula = `${reducedValue} + 3d6 = ${redBonus}`;
        description = `Critical! ${formatRankDisplay(reducedRank)} base + 3d6`;
        break;

      case RollResult.Yellow:
        // Yellow: reduced base (full)
        damage = reducedValue;
        formula = `${reducedValue}`;
        description = `Success! ${formatRankDisplay(reducedRank)} base damage`;
        break;

      case RollResult.Green:
        // Green: reduced base ÷ 2
        damage = Math.floor(reducedValue / 2);
        formula = `${reducedValue} ÷ 2`;
        description = `Half Success! ${formatRankDisplay(reducedRank)} base ÷ 2`;
        break;

      case RollResult.White:
      default:
        // White: reduced base ÷ 4
        damage = Math.floor(reducedValue / 4);
        formula = `${reducedValue} ÷ 4`;
        description = `Glancing Blow! ${formatRankDisplay(reducedRank)} base ÷ 4`;
        break;
    }
  }

  return {
    damage,
    baseRank: powerRank,
    reducedRank,
    attackTier,
    defenseTier,
    rankReduction,
    formula,
    description,
    bonusRoll: preRolledBonus ? undefined : bonusRoll // Don't return pre-rolled bonus (already shown)
  };
}

/**
 * Apply damage to an actor, reducing armor first then health
 * Priority: Equipped armor soaks first, Body Armor power soaks remainder, then health
 * @param actor Actor to apply damage to
 * @param damage Amount of damage to apply
 * @returns Object with armor damage, health damage, and remaining values
 */
export async function applyDamageToActor(
  actor: FaseripActor,
  damage: number
): Promise<{
  armorDamage: number;
  healthDamage: number;
  newArmorValue: number;
  newHealthValue: number;
}> {
  const system = actor.system as any;
  const currentFormId = system.currentFormId;

  // Get degrading armor setting
  const degradingArmorEnabled =
    game.settings.get("faserip", "degradingArmor") ?? false;

  // Armor is derived from body armor power + equipped armor items.
  // If powers are negated for this actor (e.g. inside a power-negation
  // region), Body Armor stops soaking damage entirely.
  const activeFormId = system.currentFormId;
  const bodyArmorPower = isPowersNegated(actor)
    ? undefined
    : (system.powers || []).find(
        (p: any) =>
          p.name.toLowerCase().replace(/[\s_-]+/g, "") === "bodyarmor" &&
          (!p.formIds?.length || p.formIds.includes(activeFormId))
      );

  // Find equipped armor from actor.items collection (Item documents)
  const equippedArmorItems = actor.items.filter(
    (item): item is ArmorItem => isArmorItem(item) && item.system.equipped
  );

  const currentArmor = system.resources?.armor?.value || 0;
  const currentHealth =
    system.healthByForm?.[currentFormId] ??
    system.resources?.health?.value ??
    0;

  let armorDamage = 0;
  let healthDamage = 0;
  let newArmorValue = currentArmor;
  let newHealthValue = currentHealth;

  const updates: Record<string, any> = {};

  if (currentArmor > 0) {
    // Apply damage to armor first
    armorDamage = Math.min(damage, currentArmor);

    // Calculate new armor value based on degrading setting
    // When degrading is disabled, armor soaks but doesn't reduce
    newArmorValue = degradingArmorEnabled
      ? currentArmor - armorDamage
      : currentArmor;

    // Only reduce armor values if degrading armor is enabled
    if (degradingArmorEnabled) {
      // Reduce armor values (EQUIPPED ARMOR FIRST, then body armor power)
      let remainingArmorDamage = armorDamage;

      // Equipped armor items soak first (update each item directly)
      for (const armorItem of equippedArmorItems) {
        if (remainingArmorDamage <= 0) break;

        const armorValue = armorItem.system.value || 0;
        const armorReduction = Math.min(remainingArmorDamage, armorValue);

        if (armorReduction > 0) {
          await armorItem.update({
            "system.value": armorValue - armorReduction
          } as Record<string, unknown>);
          remainingArmorDamage -= armorReduction;
        }
      }

      // Body Armor power soaks remainder
      if (bodyArmorPower && remainingArmorDamage > 0) {
        const bodyArmorReduction = Math.min(
          remainingArmorDamage,
          bodyArmorPower.value
        );
        // Clone powers array and update the specific power
        const updatedPowers = [...system.powers];
        const powerIndex = updatedPowers.findIndex(
          (p: any) => p.id === bodyArmorPower.id
        );
        if (powerIndex !== -1) {
          updatedPowers[powerIndex] = {
            ...updatedPowers[powerIndex],
            value: bodyArmorPower.value - bodyArmorReduction
          };
          updates["system.powers"] = updatedPowers;
        }
      }
    }

    // NOTE: Do NOT manually set system.resources.armor.value here
    // It's a derived value that gets automatically recalculated in prepareDerivedData()
    // from the individual armor sources (equipped armor + body armor power)

    // If damage exceeds armor, overflow to health
    const overflow = damage - armorDamage;
    if (overflow > 0) {
      healthDamage = overflow;
      newHealthValue = currentHealth - healthDamage;
    }
  } else {
    // No armor, all damage goes to health
    healthDamage = damage;
    newHealthValue = currentHealth - healthDamage;
  }

  // Update health in healthByForm for current form
  if (healthDamage > 0) {
    // Get existing healthByForm or create new one
    const existingHealthByForm = system.healthByForm || {};
    const updatedHealthByForm = {
      ...existingHealthByForm,
      [currentFormId]: newHealthValue
    };
    updates["system.healthByForm"] = updatedHealthByForm;
    // CRITICAL: Also update resources.health.value directly
    // prepareDerivedData() will recalculate from healthByForm, but we need immediate update
    updates["system.resources.health.value"] = newHealthValue;
  }

  // Update actor with new values
  try {
    await actor.update(updates);
  } catch (error) {
    console.error("FASERIP Combat | Error updating actor:", error);
  }

  // Mark actor as dead once health reaches the -20 death threshold
  if (newHealthValue <= -20) {
    await actor.toggleStatusEffect("dead", { active: true });
  }

  return {
    armorDamage,
    healthDamage,
    newArmorValue,
    newHealthValue
  };
}

/**
 * Execute a full combat flow: attack → defense prompt → resolution → damage
 * Returns CombatAttackResult with attack roll total and optional pending damages
 * When deferDamageApplication is true, damage is accumulated but not applied
 */
export async function executeCombatAttack(
  attackData: AttackData
): Promise<CombatAttackResult | null> {
  const linkState = { rolled: false };
  const result = await executeCombatAttackInner({ ...attackData, linkState });
  if (linkState.rolled && !attackData.linkedMirror) {
    await mirrorLinkedAttacks(attackData);
  }
  return result;
}

/**
 * Per-hit attack data supplied by a combo caller. The combo plumbing
 * (attacker, combo index/total, deferral, botch count) is filled in by
 * executeComboSequence.
 */
export type ComboHitAttack = Omit<
  AttackData,
  | "attacker"
  | "comboIndex"
  | "comboTotal"
  | "actionsBeforeThisCombo"
  | "deferDamageApplication"
  | "comboBotchCount"
>;

export interface ComboSequenceOptions {
  attacker: FaseripActor;
  /** Number of combo actions (each incurs the combo penalty). */
  comboCount: number;
  /** Attacks fired per action (multi-weapon). Defaults to 1. */
  armCount?: number;
  /** Actions already taken this turn before the combo began. */
  actionsBefore: number;
  /** Build the attack for a given 0-based action and arm. `label` names the weapon in chat messages. */
  buildAttack: (
    actionIndex: number,
    armIndex: number
  ) => { attack: ComboHitAttack; label?: string };
  /**
   * Polled before each attack. Returning true stops the combo cleanly: attacks
   * already rolled still apply their damage, the rest are not rolled.
   */
  shouldCancel?: () => boolean;
  /** Called once per attack that was rolled, cancelled or botched, in order. */
  onAttack?: (record: ComboAttackRecord) => void;
}

/** What happened on one attack of a combo (for callers that report per-attack results). */
export interface ComboAttackRecord {
  /** 1-based combo action this attack belongs to. */
  comboIndex: number;
  /** 0-based arm within the action (always 0 unless armCount > 1). */
  armIndex: number;
  label?: string;
  /** Roll total used for botch detection; null when the attack did not resolve. */
  rollTotal: number | null;
  botched: boolean;
  /** The attack was cancelled (dialog/manual roll cancelled) before it resolved. */
  cancelled: boolean;
  /** Damage this attack contributed, per defender, before cumulative application. */
  hits: PendingDamage[];
}

export interface ComboSequenceResult {
  /** Actions that were actually rolled (a botched action still counts). */
  actionsCompleted: number;
  botched: boolean;
  cancelled: boolean;
  /** Stopped because `shouldCancel` returned true (implies `cancelled`). */
  stoppedByRequest: boolean;
  /** One record per attack that was attempted, in order. */
  attacks: ComboAttackRecord[];
  /** Everything that was handed to applyPendingDamages, unmerged. */
  pendingDamages: PendingDamage[];
}

const comboDelay = (ms = 500) =>
  new Promise(resolve => setTimeout(resolve, ms));

/**
 * Run a whole combo: roll each hit with deferred damage, stop on a botch or
 * cancellation, and ALWAYS apply the damage accumulated by the hits that did
 * land (a later botch must not forfeit earlier hits). Lives here rather than
 * in the sheets so damage application never depends on a sheet being open.
 */
export async function executeComboSequence(
  opts: ComboSequenceOptions
): Promise<ComboSequenceResult> {
  const { attacker, comboCount, actionsBefore, buildAttack } = opts;
  const armCount = Math.max(1, opts.armCount ?? 1);
  const allPendingDamages: PendingDamage[] = [];
  const outcome: ComboSequenceResult = {
    actionsCompleted: 0,
    botched: false,
    cancelled: false,
    stoppedByRequest: false,
    attacks: [],
    pendingDamages: allPendingDamages
  };
  let botchCount = 0;

  const postMessage = (style: string, html: string) =>
    ChatMessage.create({
      speaker: ChatMessage.getSpeaker({ actor: attacker }),
      content: `<div class="fsr-combat-message" style="${style} padding: 0.5rem; border-radius: 4px;">${html}</div>`
    });

  try {
    for (
      let i = 0;
      i < comboCount && !outcome.botched && !outcome.cancelled;
      i++
    ) {
      let rolledAny = false;

      for (let j = 0; j < armCount; j++) {
        if (opts.shouldCancel?.()) {
          outcome.cancelled = true;
          outcome.stoppedByRequest = true;
          await postMessage(
            "background: #6b7280; color: #e5e7eb;",
            `<strong>Combo Cancelled</strong><p style="margin: 0.25rem 0 0 0; font-size: 0.9rem;">${attacker.name}'s combo was cancelled before attack ${i + 1} of ${comboCount}. Remaining attacks cancelled.</p>`
          );
          break;
        }
        const { attack, label } = buildAttack(i, j);
        const where =
          armCount > 1
            ? `${attacker.name}'s ${label ?? "attack"} (arm ${j + 1}/${armCount}) %s on action ${i + 1}/${comboCount}.`
            : `${attacker.name}'s attack %s on attack ${i + 1} of ${comboCount}.`;

        const result = await executeCombatAttack({
          ...attack,
          attacker,
          actionsBeforeThisCombo: actionsBefore,
          comboIndex: i + 1,
          comboTotal: comboCount,
          deferDamageApplication: true,
          comboBotchCount: botchCount
        });

        const record: ComboAttackRecord = {
          comboIndex: i + 1,
          armIndex: j,
          label,
          rollTotal: result?.attackRollTotal ?? null,
          botched: false,
          cancelled: result === null || result.attackRollTotal === null,
          hits: result?.pendingDamages ?? []
        };
        outcome.attacks.push(record);

        if (result === null || result.attackRollTotal === null) {
          opts.onAttack?.(record);
          outcome.cancelled = true;
          await postMessage(
            "background: #6b7280; color: #e5e7eb;",
            `<strong>Attack Cancelled</strong><p style="margin: 0.25rem 0 0 0; font-size: 0.9rem;">${where.replace("%s", "did not resolve")} Remaining attacks cancelled.</p>`
          );
          break;
        }

        rolledAny = true;
        botchCount = result.comboBotchCount;

        if (result.attackRollTotal <= 5) {
          record.botched = true;
          opts.onAttack?.(record);
          outcome.botched = true;
          await postMessage(
            "background: #991b1b; color: #fca5a5;",
            `<strong>Botch! Combo Broken!</strong><p style="margin: 0.25rem 0 0 0; font-size: 0.9rem;">${where.replace("%s", "botched")} Remaining attacks cancelled.</p>`
          );
          break;
        }

        if (result.pendingDamages?.length) {
          allPendingDamages.push(...result.pendingDamages);
        }
        opts.onAttack?.(record);

        if (j < armCount - 1) await comboDelay();
      }

      if (rolledAny) outcome.actionsCompleted++;
      if (i < comboCount - 1 && !outcome.botched && !outcome.cancelled) {
        await comboDelay();
      }
    }
  } finally {
    // Runs on botch, cancel, or an unexpected error: hits that landed still apply.
    if (allPendingDamages.length > 0) {
      await comboDelay();
      await applyPendingDamages(attacker, allPendingDamages);
    }
  }

  return outcome;
}

/**
 * Have every token linked to the attacker's token repeat this attack. Each
 * linked token is prompted for its own attack options, rolls independently,
 * and the attack counts toward its own actions this turn.
 *
 * Karma/chart-shift presets from the original attacker's dialog are dropped so
 * the partner gets its own dialog. Damage is applied per hit rather than
 * deferred, since the caller's cumulative combo damage only covers the
 * original attacker.
 */
async function mirrorLinkedAttacks(attackData: AttackData): Promise<void> {
  const attackerTokenDoc = getAttackerTokenDocument(
    attackData.attacker,
    attackData.attackerToken
  );
  if (!attackerTokenDoc) return;

  for (const partnerDoc of getLinkedTokenDocuments(attackerTokenDoc)) {
    const partnerActor = partnerDoc.actor as FaseripActor | null;
    if (!partnerActor) continue;

    const comboIndex = attackData.comboIndex ?? 1;
    // Earlier hits of this combo were already added to the partner's count
    // below, so back them out to get the count from before the combo began.
    const actionsBefore = Math.max(
      0,
      getActionsThisTurn(partnerActor.system) - (comboIndex - 1)
    );

    const result = await executeCombatAttackInner({
      ...attackData,
      attacker: partnerActor,
      attackerToken: partnerDoc.object ?? undefined,
      karmaColumnShifts: undefined,
      karmaResultShift: undefined,
      manualChartShift: undefined,
      damageRankBump: undefined,
      perAttackKarma: undefined,
      deferDamageApplication: false,
      actionsBeforeThisCombo: actionsBefore,
      comboBotchCount: 0,
      linkedMirror: true,
      linkState: undefined
    });

    if (result !== null) {
      await partnerActor.update({
        "system.actionsThisTurn": getActionsThisTurn(partnerActor.system) + 1
      } as any);
    }
  }
}

async function executeCombatAttackInner(
  attackData: AttackData
): Promise<CombatAttackResult | null> {
  const {
    attacker,
    attackAttribute,
    attackType,
    powerName,
    talentNames,
    talentCS,
    karmaColumnShifts: presetKarmaColumnShifts,
    karmaResultShift: presetKarmaResultShift,
    manualChartShift: presetManualChartShift,
    comboIndex,
    comboTotal
  } = attackData;

  // An active armor-granting power can forbid its owner from attacking
  const blockingPower = (
    ((attacker.system as any)?.powers ?? []) as any[]
  ).find(p => p.armorBlocksAttacks && isArmorPowerActive(p));
  if (blockingPower) {
    ui.notifications?.warn(
      `${attacker.name} cannot attack while ${blockingPower.name} is active.`
    );
    return null;
  }

  // Unconscious/asleep/stunned actors can't act; paralysis only stops physical attacks
  const actionBlock = getActionBlockReason(attacker, {
    physical: attackAttribute !== "psyche"
  });
  if (actionBlock) {
    ui.notifications?.warn(`${attacker.name} is ${actionBlock} and cannot attack.`);
    return null;
  }

  // Initialize array for accumulating damage when deferDamageApplication is true
  const pendingDamages: PendingDamage[] = [];

  // Get targeted tokens - use explicit targets if provided, otherwise use selected targets
  let targets = attackData.targets
    ? attackData.targets
    : attackData.resolveTargetsAfterRoll
      ? [] // Decided after the roll - see resolveTargetsAfterRoll
      : // @ts-expect-error - game.user.targets may not be typed
        (Array.from(game.user?.targets ?? []) as Token[]);

  // MULTI-TARGET HANDLING:
  // If NOT multi-hit and multiple targets, process each target individually with separate rolls
  // IMPORTANT: If comboIndex/comboTotal are already set (from combo dialog), preserve them
  // Only use multi-target indexing if NOT part of a combo attack
  if (!attackData.multiHit && targets.length > 1 && !attackData.comboIndex) {
    let cumulativeBotches = attackData.comboBotchCount ?? 0;

    for (let i = 0; i < targets.length; i++) {
      const result = await executeCombatAttackInner({
        ...attackData,
        targets: [targets[i]], // Single target
        comboIndex: i + 1, // 1-based index for combo penalty
        comboTotal: targets.length, // Total number of targets
        comboBotchCount: cumulativeBotches // Pass cumulative botch count
      });

      // Check for cancellation (null) - break combo immediately
      if (result === null) {
        // Cancellation message already shown by executeCombatAttack
        break;
      }

      // Update cumulative botch count from result
      cumulativeBotches = result.comboBotchCount;

      // Check for botch (1-5) - break combo immediately
      if (result.attackRollTotal !== null && result.attackRollTotal <= 5) {
        // Show message about combo break
        await ChatMessage.create({
          speaker: ChatMessage.getSpeaker({ actor: attacker }),
          content: `<div class="fsr-combat-message" style="background: #991b1b; color: #fca5a5; padding: 0.5rem; border-radius: 4px;">
            <strong>Botch! Combo Broken!</strong>
            <p style="margin: 0.25rem 0 0 0; font-size: 0.9rem;">${attacker.name}'s attack botched on target ${i + 1} of ${targets.length}. Remaining attacks cancelled.</p>
          </div>`
        });
        break;
      }

      // Brief delay between attacks for readability
      if (i < targets.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    return null;
  }

  // If no targets, show warning and just roll the attack without combat flow
  if (targets.length === 0 && !attackData.resolveTargetsAfterRoll) {
    const system = attacker.system as any;
    const attackAttr = getEffectiveAttributeData(
      attacker,
      attackAttribute as AttributeKey
    );
    if (!attackAttr) {
      ui.notifications?.error(`${attackAttribute} attribute not found!`);
      return null;
    }

    const attackRank = attackAttr.rank as Rank;
    const attackValue = attackAttr.value;
    const currentKarma = system.resources?.karma?.value ?? 0;

    // If karma/modifiers are already set (from caller), use them directly
    let karmaColumnShifts: number;
    let karmaResultShift: number;
    let manualChartShift: number;
    if (
      presetKarmaColumnShifts !== undefined ||
      presetKarmaResultShift !== undefined ||
      presetManualChartShift !== undefined
    ) {
      karmaColumnShifts = presetKarmaColumnShifts ?? 0;
      karmaResultShift = presetKarmaResultShift ?? 0;
      manualChartShift = presetManualChartShift ?? 0;
    } else {
      // Show attack options dialog
      const attackOptions = await showActionOptionsDialog(
        attacker.name!,
        attackAttribute.charAt(0).toUpperCase() + attackAttribute.slice(1),
        attackRank,
        currentKarma,
        powerName,
        talentCS,
        attackData.actionsBeforeThisCombo,
        snapshotTemporaryModifiers(attacker),
        undefined,
        attacker
      );

      if (!attackOptions) {
        return null;
      }

      // Extract first attack's karma settings from combo result
      const firstAttackKarma = attackOptions.attackKarmaSettings[0];
      karmaColumnShifts = firstAttackKarma?.columnShifts ?? 0;
      karmaResultShift = firstAttackKarma?.resultShift ?? 0;
      manualChartShift = attackOptions.manualChartShift ?? 0;
    }

    // Get consecutive botch penalty from combo (not from actor flags - this is per-combo)
    const comboBotchCount = attackData.comboBotchCount ?? 0;
    const botchPenalty = -comboBotchCount;

    // Penalty rules (same as main path below):
    //   Single attack: free (0) on first action of turn, else -(actionsThisTurn + 1)
    //   Combo hit P: always -(actionsBeforeThisCombo + P), even first action
    //   Multi-hit (AoE): never penalized
    const noTargetComboPenalty = (() => {
      if (attackData.multiHit) return 0;
      const actionsBefore = attackData.actionsBeforeThisCombo ?? 0;
      if (comboTotal && comboTotal > 1) {
        return -(actionsBefore + (comboIndex ?? 1));
      }
      return actionsBefore === 0 ? 0 : -(actionsBefore + 1);
    })();

    // Show botch penalty warning if active
    if (comboBotchCount > 0) {
      await ChatMessage.create({
        speaker: ChatMessage.getSpeaker({ actor: attacker }),
        content: `<div class="fsr-combat-message" style="background: #dc2626; color: #fca5a5; padding: 0.5rem; border-radius: 4px; margin-bottom: 0.5rem;">
          <strong>⚠️ Combo Botch Penalty Active!</strong>
          <p style="margin: 0.25rem 0 0 0; font-size: 0.9rem;">${attacker.name} has botched ${comboBotchCount} time${comboBotchCount > 1 ? "s" : ""} in this combo. Attack suffers -${comboBotchCount} CS penalty.</p>
        </div>`
      });
    }

    // Roll and show attack (no combat flow) - include talent bonus, combo penalty, and botch penalty
    const noTargetRoll = await FaseripRoll.rollAttribute(
      powerName ||
        attackAttribute.charAt(0).toUpperCase() + attackAttribute.slice(1),
      attackRank,
      attackValue,
      manualChartShift + (talentCS || 0) + noTargetComboPenalty + botchPenalty,
      attacker,
      talentNames,
      {
        attackRoll: true,
        attackType,
        powerName,
        comboIndex,
        comboTotal
      },
      karmaColumnShifts,
      karmaResultShift,
      false // Show message
    );

    if (attackData.linkState) attackData.linkState.rolled = true;

    // Return attack total for combo botch detection
    const noTargetTotal =
      (noTargetRoll.modifiedTotal ?? noTargetRoll.roll.total) || 0;

    // Track botches within this combo
    const newBotchCount =
      noTargetTotal <= 5 ? comboBotchCount + 1 : comboBotchCount;

    return {
      attackRollTotal: noTargetTotal,
      pendingDamages: [],
      comboBotchCount: newBotchCount
    };
  }

  // Step 1: Roll attack (but don't show yet)
  const system = attacker.system as any;
  const attackAttr = getEffectiveAttributeData(
    attacker,
    attackAttribute as AttributeKey
  );
  if (!attackAttr) {
    ui.notifications?.error(`${attackAttribute} attribute not found!`);
    return null;
  }

  const attackRank =
    attackData.attackRankOverride?.rank ?? (attackAttr.rank as Rank);
  const attackValue = attackData.attackRankOverride?.value ?? attackAttr.value;

  // Step 0.5: Get attack options (either preset from caller or show options dialog)
  const currentKarma = system.resources?.karma?.value ?? 0;
  let attackOptions;
  let karmaColumnShifts: number;
  let karmaResultShift: number;
  let manualChartShift: number;
  let damageRankBump: number = 0;

  if (
    presetKarmaColumnShifts !== undefined ||
    presetKarmaResultShift !== undefined ||
    presetManualChartShift !== undefined
  ) {
    // Use preset values from caller (combo attack scenario)
    karmaColumnShifts = presetKarmaColumnShifts ?? 0;
    karmaResultShift = presetKarmaResultShift ?? 0;
    manualChartShift = presetManualChartShift ?? 0;
    damageRankBump = attackData.damageRankBump ?? 0;
  } else {
    // Show attack options dialog. Include the defender's "incoming attack"
    // modifiers (e.g. "foes get +2CS to hit me") for display only - they're
    // applied to the roll unconditionally later via
    // consumeIncomingAttackModifiers, not something the attacker can opt out of.
    const defenderSnapshot = targets[0]?.actor
      ? snapshotTemporaryModifiers(targets[0].actor)
      : [];

    attackOptions = await showActionOptionsDialog(
      attacker.name!,
      attackAttribute.charAt(0).toUpperCase() + attackAttribute.slice(1),
      attackRank,
      currentKarma,
      powerName,
      talentCS,
      attackData.actionsBeforeThisCombo,
      snapshotTemporaryModifiers(attacker),
      defenderSnapshot,
      attacker
    );

    if (!attackOptions) {
      // User cancelled
      return null;
    }

    // Extract first attack's karma settings from combo result
    const firstAttackKarma = attackOptions.attackKarmaSettings[0];
    karmaColumnShifts = firstAttackKarma?.columnShifts ?? 0;
    karmaResultShift = firstAttackKarma?.resultShift ?? 0;
    manualChartShift = attackOptions.manualChartShift ?? 0;
    damageRankBump = attackOptions.damageRankBump ?? 0;
  }

  // Get consecutive botch penalty from combo (not from actor flags - this is per-combo)
  const comboBotchCount = attackData.comboBotchCount ?? 0;
  const botchPenalty = -comboBotchCount;

  // Penalty rules:
  //   Single attack: free (0) on first action of turn, else -(actionsThisTurn + 1)
  //   Combo hit P: always -(actionsBeforeThisCombo + P), even if it's the first action
  //   Multi-hit (AoE): never penalized
  const comboPenalty = (() => {
    if (attackData.multiHit) return 0;
    const actionsBefore = attackData.actionsBeforeThisCombo ?? 0;
    if (comboTotal && comboTotal > 1) {
      return -(actionsBefore + (comboIndex ?? 1));
    }
    // Single attack
    return actionsBefore === 0 ? 0 : -(actionsBefore + 1);
  })();

  // Apply any "incoming attack" debuffs/buffs the defender has active against
  // them (e.g. "foes get +2CS to hit me next attack") - these live on the
  // defender's actor, not the attacker's, so they're folded in here rather
  // than via consumeTriggeredModifiers (which only looks at the attacker).
  const defenderActor = targets[0]?.actor as FaseripActor | undefined;
  const incomingAttackCS = defenderActor
    ? (await consumeIncomingAttackModifiers(defenderActor)) +
      getIncomingAttackStatusShift(defenderActor)
    : 0;

  // Calculate total chart shift (manual + talent bonuses + combo penalty + botch penalty)
  const totalChartShift =
    manualChartShift +
    (talentCS || 0) +
    comboPenalty +
    botchPenalty +
    incomingAttackCS;

  // Step 1: Roll attack with applied chart shifts
  // Pass karma shifts to rollAttribute - it will handle deduction and application
  let attackRoll;
  try {
    attackRoll = await FaseripRoll.rollAttribute(
      attackAttribute.charAt(0).toUpperCase() + attackAttribute.slice(1),
      attackRank,
      attackValue,
      totalChartShift, // Manual chart shift only
      attacker,
      talentNames, // Pass talent names from attack data
      {
        attackRoll: true,
        attackType,
        powerName
      },
      karmaColumnShifts, // Let rollAttribute handle column shifts
      karmaResultShift, // Let rollAttribute handle result shift
      true // Skip message - we'll show it after defenses are chosen
    );
  } catch (error: any) {
    // Handle manual roll cancellation
    if (error?.message === "Roll cancelled") {
      // User cancelled the manual roll entry - treat as combo break
      if (comboIndex && comboTotal && comboTotal > 1) {
        await ChatMessage.create({
          speaker: ChatMessage.getSpeaker({ actor: attacker }),
          content: `<div class="fsr-combat-message" style="background: #6b7280; color: #e5e7eb; padding: 0.5rem; border-radius: 4px;">
            <strong>Roll Cancelled - Combo Broken!</strong>
            <p style="margin: 0.25rem 0 0 0; font-size: 0.9rem;">${attacker.name} cancelled the roll on attack ${comboIndex} of ${comboTotal}. Remaining attacks cancelled.</p>
          </div>`
        });
      }
      return null;
    }
    // Re-throw other errors
    throw error;
  }

  // Use karma-modified total if available (for botch detection), otherwise use raw roll total
  const attackTotal = (attackRoll.modifiedTotal ?? attackRoll.roll.total) || 0;

  // Track botches within this combo
  const newBotchCount =
    attackTotal <= 5 ? comboBotchCount + 1 : comboBotchCount;
  if (attackTotal <= 5) {
    // Botch detected
  }

  // Deduct damage karma ONLY if using attack options dialog (not preset values from StatsTab)
  // When using preset values, karma is already deducted in StatsTab
  if (
    attackOptions &&
    attackOptions.attackKarmaSettings &&
    presetKarmaColumnShifts === undefined &&
    presetKarmaResultShift === undefined &&
    presetManualChartShift === undefined
  ) {
    let totalDamageKarma = 0;

    // Calculate total damage karma cost from all attacks
    for (let i = 0; i < attackOptions.attackKarmaSettings.length; i++) {
      const attack = attackOptions.attackKarmaSettings[i];
      const comboPenalty = -(i + 1); // Combo penalty for this attack

      // Damage rank shift cost (same as pre-roll CS calculation)
      if (attack.damageRankShift > 0) {
        const effectiveRank = applyChartShift(
          attackRank,
          comboPenalty + (talentCS || 0)
        );
        const shiftedRank = applyChartShift(
          effectiveRank,
          attack.damageRankShift
        );
        const effectiveValue = RANK_VALUES[effectiveRank] || 6;
        const shiftedValue = RANK_VALUES[shiftedRank] || 6;
        const scoreDiff = Math.abs(shiftedValue - effectiveValue);
        totalDamageKarma += Math.max(10, scoreDiff);
      }

      // Damage bonus cost (1:1 ratio, minimum 10)
      if (attack.damageBonus > 0) {
        totalDamageKarma += Math.max(10, attack.damageBonus);
      }
    }

    // Deduct karma if any damage karma was spent
    if (totalDamageKarma > 0) {
      const actorSystem = (attacker as any).system;
      const currentKarma = actorSystem?.resources?.karma?.value || 0;
      const newKarmaValue = Math.max(0, currentKarma - totalDamageKarma);

      await attacker.update({
        // @ts-expect-error - TypeScript doesn't recognize the update method on Actor
        "system.resources.karma.value": newKarmaValue
      });

      // Sync karma with Charman if character is linked
      const charmanData = actorSystem?.charman;
      if (charmanData?.username && charmanData?.characterName) {
        try {
          const service = getCharmanService();
          await service.updateKarma(
            charmanData.username,
            charmanData.characterName,
            newKarmaValue
          );
        } catch (error) {
          // Service not initialized or sync failed - ignore silently
          console.warn("Could not sync karma to Charman:", error);
        }
      }
    }
  }

  // Show the attack roll to chat BEFORE defense dialogs
  // ChatMessage.create will handle the dice animation automatically
  const attackMetadata = (attackRoll as any).metadata || {};

  // Build attack name (combo info will be added by toMessage if present in flags)
  const attackName = powerName
    ? `${powerName} Attack`
    : `${attackAttribute.charAt(0).toUpperCase() + attackAttribute.slice(1)} Attack`;

  // Show botch penalty warning if active
  if (comboBotchCount > 0) {
    await ChatMessage.create({
      speaker: ChatMessage.getSpeaker({ actor: attacker }),
      content: `<div class="fsr-combat-message" style="background: #dc2626; color: #fca5a5; padding: 0.5rem; border-radius: 4px; margin-bottom: 0.5rem;">
        <strong>⚠️ Combo Botch Penalty Active!</strong>
        <p style="margin: 0.25rem 0 0 0; font-size: 0.9rem;">${attacker.name} has botched ${comboBotchCount} time${comboBotchCount > 1 ? "s" : ""} in this combo. Attack suffers -${comboBotchCount} CS penalty.</p>
      </div>`
    });
  }

  const attackMessage = await attackRoll.toMessage(
    attackName,
    attacker,
    attackMetadata.talentNames,
    attackMetadata.preRollKarma || 0,
    attackMetadata.postRollKarma || 0,
    attackMetadata.karmaColumnShifts || 0,
    {
      attackRoll: true,
      attackType,
      powerName,
      targetCount: targets.length,
      comboIndex,
      comboTotal,
      ...(attackMetadata.additionalFlags || {})
    }
  );

  if (attackData.linkState) attackData.linkState.rolled = true;

  // Wait for dice animation to complete before showing defense dialog
  if ((game as any).dice3d && attackMessage) {
    await (game as any).dice3d.waitFor3DAnimationByMessageID(attackMessage.id);
  }

  // A remote-placed area is thrown first and only then knows who it caught
  // (a white roll scatters it off-target), so targets are decided here.
  if (attackData.resolveTargetsAfterRoll) {
    targets = await attackData.resolveTargetsAfterRoll(attackRoll);
  }

  // Calculate effective attack rank after all modifiers (including combo penalty)
  const effectiveAttackRank = applyChartShift(
    attackRank,
    karmaColumnShifts + manualChartShift + (talentCS || 0) + comboPenalty
  );

  // Step 2: Request defense responses from all targets
  const defenseResponses: Array<any> = [];

  for (const target of targets) {
    const targetActor = target.actor as FaseripActor | undefined;

    if (!targetActor) {
      console.warn("FASERIP Combat | Target has no actor:", target.name);
      defenseResponses.push(null);
      continue;
    }

    // Check if target is stunned before requesting defense
    // @ts-expect-error - hasStatusEffect may not be in types
    const isStunned = target.actor?.hasStatusEffect?.("stun") || false;

    if (isStunned) {
      // Create chat message once here (not in handler to avoid duplicates)
      ChatMessage.create({
        content: `<div class="faserip-chat-card">
          <div class="card-header">
            <h3><i class="fas fa-dizzy"></i> Stunned!</h3>
          </div>
          <div class="card-body">
            <p><strong>${targetActor.name}</strong> is stunned and cannot defend!</p>
          </div>
        </div>`,
        speaker: ChatMessage.getSpeaker({ actor: targetActor })
      });
      // Add takeHit response without prompting
      defenseResponses.push({ defenseType: "takeHit" });
      continue;
    }

    // Dead targets cannot defend at all
    if (isActorDead(targetActor)) {
      ChatMessage.create({
        content: `<div class="faserip-chat-card">
          <div class="card-header">
            <h3><i class="fas fa-skull-crossbones"></i> Dead!</h3>
          </div>
          <div class="card-body">
            <p><strong>${targetActor.name}</strong> is dead and cannot defend!</p>
          </div>
        </div>`,
        speaker: ChatMessage.getSpeaker({ actor: targetActor })
      });
      defenseResponses.push({ defenseType: "takeHit" });
      continue;
    }

    // Unconscious targets cannot physically defend, but can still use mental defenses
    const defenseAttributeForAttackType =
      attackType === "psyche"
        ? "psyche"
        : attackType === "strength"
          ? "strength"
          : attackType === "ranged" || attackType === "thrown"
            ? "agility"
            : "fighting";

    if (
      (isActorUnconscious(targetActor) ||
        cannotPhysicallyDefend(targetActor)) &&
      isPhysicalDefenseAttribute(defenseAttributeForAttackType)
    ) {
      ChatMessage.create({
        content: `<div class="faserip-chat-card">
          <div class="card-header">
            <h3><i class="fas fa-skull"></i> Unconscious!</h3>
          </div>
          <div class="card-body">
            <p><strong>${targetActor.name}</strong> is unconscious and cannot physically defend!</p>
          </div>
        </div>`,
        speaker: ChatMessage.getSpeaker({ actor: targetActor })
      });
      defenseResponses.push({ defenseType: "takeHit" });
      continue;
    }

    const defenseResponse = await requestDefenseResponse({
      targetActorId: targetActor.id!,
      targetTokenId: target.id,
      attackerName: attacker.name!,
      attackRoll: attackTotal,
      attackType,
      attackAttribute:
        attackAttribute.charAt(0).toUpperCase() + attackAttribute.slice(1),
      attackResult: attackRoll.getResultText(),
      attackRank: effectiveAttackRank,
      powerName,
      comboIndex,
      comboTotal
    });

    defenseResponses.push(defenseResponse);
  }

  // Step 2.5: For multi-hit/AOE attacks with crit/ultimate, pre-roll bonus damage ONCE
  let sharedBonusRoll: Roll | null | undefined = undefined;
  let sharedBonusIsUltimate = false;
  if (attackData.multiHit && targets.length > 1) {
    const rollValue = attackRoll.roll.total || 0;
    if (rollValue === 100) {
      // Ultimate crit - roll 5d10 once for all targets
      sharedBonusRoll = await createRoll(
        "5d10",
        "Ultimate Damage Bonus (AOE)",
        "d10"
      );
      if (!sharedBonusRoll) {
        sharedBonusRoll = await Roll.create("0");
        await sharedBonusRoll.evaluate();
      }
      sharedBonusIsUltimate = true;
      // Will show to chat AFTER damage cards
    } else if (attackRoll.result === RollResult.Red) {
      // Red crit - roll 3d6 once for all targets
      sharedBonusRoll = await createRoll(
        "3d6",
        "Critical Damage Bonus (AOE)",
        "d6"
      );
      if (!sharedBonusRoll) {
        sharedBonusRoll = await Roll.create("0");
        await sharedBonusRoll.evaluate();
      }
      sharedBonusIsUltimate = false;
      // Will show to chat AFTER damage cards
    }
  }

  // Step 3: Show results and determine hits
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    const defenseResponse = defenseResponses[i];
    const targetActor = target.actor as FaseripActor | undefined;

    if (!targetActor) continue;

    let attackHit = false;
    let defenseRoll = null;
    let combatComparison: any = null;

    if (!defenseResponse || defenseResponse.defenseType === "takeHit") {
      // Target took the hit without defending
      attackHit = true;

      const attackResultText = attackRoll.getResultText();
      const attackResultClass = attackRoll.getResultClass();
      const attackTier = getResultTier(attackRoll);

      combatComparison = {
        attackTotal,
        defenseTotal: 0,
        attackTier,
        defenseTier: 0,
        attackResultText,
        attackResultClass,
        defenseResultText: "No Defense",
        defenseResultClass: "white",
        attackHit: true
      };
    } else {
      // Target defended - defense roll card was already shown on their client
      // We just need to reconstruct the result for damage calculation

      // Create a minimal roll object for tier calculation
      if (defenseResponse._rollJSON) {
        const reconstructedRoll = Roll.fromData(defenseResponse._rollJSON);
        defenseRoll = {
          roll: reconstructedRoll,
          result: defenseResponse._resultText
            ?.toLowerCase()
            .includes("critical")
            ? RollResult.Red
            : defenseResponse._resultText?.toLowerCase().includes("success") &&
                !defenseResponse._resultText?.toLowerCase().includes("half")
              ? RollResult.Yellow
              : defenseResponse._resultText?.toLowerCase().includes("half")
                ? RollResult.Green
                : RollResult.White,
          getResultText: () => defenseResponse._resultText || "Success",
          getResultClass: () => defenseResponse._resultClass || "green"
        } as any;
      }

      const defenseTotal = defenseResponse.defenseRoll || 0;

      // Get tiers for comparison
      const attackTier = getResultTier(attackRoll);
      const defenseTier = defenseRoll ? getResultTier(defenseRoll) : 0;

      // Check for Ultimate (100) results - 100 ALWAYS TRUMPS except another 100
      const attackIs100 = (attackRoll.roll.total || 0) === 100;
      const defenseIs100 = defenseRoll
        ? (defenseRoll.roll.total || 0) === 100
        : false;

      if (attackIs100 && defenseIs100) {
        // Both rolled 100 - defense wins (defender advantage on ties) + counter (melee only)
        attackHit = false;

        // Offer counter-attack for Ultimate defense (melee attacks only)
        if (attackType === "melee") {
          const counterResponse = await requestCounterAttackResponse({
            defenderActorId: targetActor.id!,
            defenderTokenId: target.id,
            defenderName: targetActor.name,
            attackerName: attacker.name,
            defenseRoll: defenseRoll.roll.total || 100,
            attackRoll: attackRoll.roll.total || 100,
            defenseResultColor: defenseRoll.result,
            attackResultColor: attackRoll.result,
            counterType: "ultimate-vs-ultimate"
          });

          if (counterResponse?.counterAttack) {
            await ChatMessage.create({
              speaker: ChatMessage.getSpeaker({ actor: targetActor }),
              content: `<div class="fsr-combat-message result-ultimate">
                <h3 style="margin: 0; font-size: 1rem;">⚡ Ultimate Counter-Attack!</h3>
                <p style="margin: 0.25rem 0; font-size: 0.9rem;"><strong>${targetActor.name}</strong> counters ${attacker.name}'s Ultimate attack!</p>
              </div>`
            });

            await new Promise(resolve => setTimeout(resolve, 500));

            // Find attacker's token to target for counter attack
            const attackerToken = canvas?.tokens?.placeables.find(
              (t: Token) => t.actor?.id === attacker.id
            );

            await executeCombatAttackInner({
              attacker: targetActor,
              targets: attackerToken ? [attackerToken] : [],
              attackAttribute: "fighting",
              attackType: "melee",
              effectType: "damage",
              powerName: "Ultimate Counter-Attack"
            });

            continue;
          }
        }
      } else if (attackIs100) {
        // Attack is 100, defense is not - attack ALWAYS hits (trumps Red defense)
        attackHit = true;
      } else if (defenseIs100) {
        // Defense is 100, attack is not - defense ALWAYS succeeds + counter (melee only)
        attackHit = false;

        // Offer counter-attack (melee attacks only)
        if (attackType === "melee") {
          const counterResponse = await requestCounterAttackResponse({
            defenderActorId: targetActor.id!,
            defenderTokenId: target.id,
            defenderName: targetActor.name,
            attackerName: attacker.name,
            defenseRoll: defenseRoll.roll.total || 100,
            attackRoll: attackRoll.roll.total || 0,
            defenseResultColor: defenseRoll.result,
            attackResultColor: attackRoll.result,
            counterType: "ultimate-vs-normal"
          });

          if (counterResponse?.counterAttack) {
            await ChatMessage.create({
              speaker: ChatMessage.getSpeaker({ actor: targetActor }),
              content: `<div class="fsr-combat-message result-ultimate">
                <h3 style="margin: 0; font-size: 1rem;">⚡ Ultimate Counter-Attack!</h3>
                <p style="margin: 0.25rem 0; font-size: 0.9rem;"><strong>${targetActor.name}</strong> counters ${attacker.name}'s attack!</p>
              </div>`
            });

            await new Promise(resolve => setTimeout(resolve, 500));

            // Find attacker's token to target for counter attack
            const attackerToken = canvas?.tokens?.placeables.find(
              (t: Token) => t.actor?.id === attacker.id
            );

            await executeCombatAttackInner({
              attacker: targetActor,
              targets: attackerToken ? [attackerToken] : [],
              attackAttribute: "fighting",
              attackType: "melee",
              effectType: "damage",
              powerName: "Ultimate Counter-Attack"
            });

            continue;
          }
        }
      } else if (defenseTier === 3) {
        // Defense is Red (not 100), attack is not 100 - complete defense + counter (melee only)
        attackHit = false;

        // Offer counter-attack (melee attacks only)
        if (attackType === "melee") {
          const counterResponse = await requestCounterAttackResponse({
            defenderActorId: targetActor.id!,
            defenderTokenId: target.id,
            defenderName: targetActor.name,
            attackerName: attacker.name,
            defenseRoll: defenseRoll.roll.total || 0,
            attackRoll: attackRoll.roll.total || 0,
            defenseResultColor: defenseRoll.result,
            attackResultColor: attackRoll.result,
            counterType: "red-vs-normal"
          });

          if (counterResponse?.counterAttack) {
            await ChatMessage.create({
              speaker: ChatMessage.getSpeaker({ actor: targetActor }),
              content: `<div class="fsr-combat-message result-red">
                <h3 style="margin: 0; font-size: 1rem;">💥 Counter-Attack!</h3>
                <p style="margin: 0.25rem 0; font-size: 0.9rem;"><strong>${targetActor.name}</strong> counters ${attacker.name}'s attack!</p>
              </div>`
            });

            await new Promise(resolve => setTimeout(resolve, 500));

            // Find attacker's token to target for counter attack
            const attackerToken = canvas?.tokens?.placeables.find(
              (t: Token) => t.actor?.id === attacker.id
            );

            await executeCombatAttackInner({
              attacker: targetActor,
              targets: attackerToken ? [attackerToken] : [],
              attackAttribute: "fighting",
              attackType: "melee",
              effectType: "damage",
              powerName: "Counter-Attack"
            });

            continue;
          }
        }
      } else {
        // Normal defense (Green/Yellow) - Compare tiers first, then roll totals if tied
        if (attackTier > defenseTier) {
          // Attack has higher tier (Red > Yellow > Green > White) - attack wins
          attackHit = true;
        } else if (attackTier < defenseTier) {
          // Defense has higher tier - defense wins
          attackHit = false;
        } else {
          // Same tier - compare roll totals (defense wins if >= attack)
          attackHit = defenseTotal < attackTotal;
        }
      }

      // Build result message with roll card information
      const attackResultText = attackRoll.getResultText();
      const attackResultClass = attackRoll.getResultClass();
      const defenseResultText = defenseRoll?.getResultText() || "Unknown";
      const defenseResultClass = defenseRoll?.getResultClass() || "white";

      // Store combat comparison data for later use in damage card
      combatComparison = {
        attackTotal,
        defenseTotal,
        attackTier,
        defenseTier,
        attackResultText,
        attackResultClass,
        defenseResultText,
        defenseResultClass,
        attackHit
      };
    }

    // Brief delay before next target
    await new Promise(resolve => setTimeout(resolve, 300));

    // Resolve each enabled statDebuffs/damageBuffs entry's chart shift +
    // duration ONCE here (keyed by the entry object itself), so both the
    // area-of-effect region below AND the direct hit target's own debuff
    // application further down reuse the exact same resolved result instead
    // of each independently re-rolling a duration for what's conceptually
    // the same debuff instance (which previously could - and did - produce
    // two different "rounds remaining" for the same entry).
    const resolvedStatDebuffs = new Map<
      PowerStatDebuffData,
      { chartShift: number; indefinite: boolean; roundsRemaining: number; roll?: Roll }
    >();
    for (const entry of attackData.statDebuffs ?? []) {
      if (!entry.enabled) continue;
      const shift = getStatDebuffShiftForResult(
        entry,
        attackRoll.result,
        attackRoll.roll.total || 0
      );
      if (!shift) continue;
      const duration = await rollEntryDuration(entry.durationFormula);
      resolvedStatDebuffs.set(entry, { chartShift: shift, ...duration });
    }

    const resolvedDamageBuffs = new Map<
      PowerDamageDebuffData,
      { chartShift: number; indefinite: boolean; roundsRemaining: number; roll?: Roll }
    >();
    for (const entry of attackData.damageBuffs ?? []) {
      if (!entry.enabled) continue;
      const shift = getDamageBuffShiftForResult(
        entry,
        attackRoll.result,
        attackRoll.roll.total || 0
      );
      if (!shift) continue;
      const duration = await rollEntryDuration(entry.durationFormula);
      resolvedDamageBuffs.set(entry, { chartShift: shift, ...duration });
    }

    // Place any configured area-of-effect region centered on the target's
    // current position - a one-time placement that doesn't follow the
    // target afterward, regardless of whether this attack deals damage.
    if (
      attackHit &&
      attackData.areaOfEffect?.enabled &&
      !attackData.resolveTargetsAfterRoll // remote-placed areas were already placed
    ) {
      await placeAreaOfEffectOnHit(
        attackData.areaOfEffect,
        Array.from(resolvedStatDebuffs.entries()).map(([entry, r]) => ({
          attribute: entry.attribute,
          chartShift: r.chartShift,
          indefinite: r.indefinite,
          roundsRemaining: r.roundsRemaining
        })),
        Array.from(resolvedDamageBuffs.values()).map(r => ({
          chartShift: r.chartShift,
          indefinite: r.indefinite,
          roundsRemaining: r.roundsRemaining
        })),
        attackData.dots,
        attackData.powerName || "Weapon",
        target,
        attackData.powerRank,
        attackData.attackerToken ?? (attacker as any)?.getActiveTokens?.(true)?.[0]
      );
    }

    // Step 5: Calculate and apply damage using hybrid system (skip if power doesn't deal damage)
    if (attackHit && attackData.effectType === "damage") {
      // Get power rank (from attackData or default to attack attribute rank)
      let powerRank = attackData.powerRank || attackRank;

      // Apply temporary damage modifiers (buffs/debuffs on the attacker),
      // plus any live aura/weapon-area-effect chart shift affecting the
      // attacker's own damage.
      const totalDamageModifierCS =
        sumChartShift(getActiveDamageModifierEffects(attacker)) +
        getPowerAuraDamageShift(attacker) +
        getWeaponAreaEffectDamageShift(attacker);

      if (totalDamageModifierCS !== 0) {
        powerRank = applyChartShift(powerRank, totalDamageModifierCS);
      }

      // Apply damage rank bump if specified (global modifier)
      if (damageRankBump !== 0) {
        powerRank = applyChartShift(powerRank, damageRankBump);
      }

      // Apply per-attack damage rank shift from karma (if using dialog OR preset values)
      let perAttackDamageRankShift = 0;
      let perAttackDamageBonus = 0;

      if (attackData.perAttackKarma) {
        // Preset per-attack karma from combo (passed via attackData)
        perAttackDamageRankShift =
          attackData.perAttackKarma.damageRankShift ?? 0;
        perAttackDamageBonus = attackData.perAttackKarma.damageBonus ?? 0;
      } else if (attackOptions && attackOptions.attackKarmaSettings) {
        // Dialog-based karma settings (single attack or no preset values)
        const karmaIndex = comboIndex ? comboIndex - 1 : 0;
        const attackKarma = attackOptions.attackKarmaSettings[karmaIndex];
        if (attackKarma) {
          perAttackDamageRankShift = attackKarma.damageRankShift ?? 0;
          perAttackDamageBonus = attackKarma.damageBonus ?? 0;
        }
      }

      // Apply per-attack damage rank shift
      if (perAttackDamageRankShift !== 0) {
        powerRank = applyChartShift(powerRank, perAttackDamageRankShift);
      }

      // Calculate damage with tier-based rank reduction
      // Pass ultimate botch flag if defender rolled 1
      const isUltimateBotch =
        defenseResponse &&
        defenseResponse.defenseType === "defend" &&
        defenseResponse._isUltimateBotch === true;

      const damageResult = await calculateDamage(
        attackRoll,
        combatComparison.defenseTier > 0 ? defenseRoll : null,
        powerRank,
        isUltimateBotch,
        sharedBonusRoll // Pass pre-rolled bonus for AOE attacks
      );

      // Apply per-attack flat damage bonus from karma
      if (perAttackDamageBonus > 0) {
        damageResult.damage += perAttackDamageBonus;
      }

      // A weapon with an enabled area-of-effect region applies its
      // statDebuffs/damageBuffs/dots to whoever is standing inside the
      // region instead (live-computed there, and DoT-ticked there) - the hit
      // target is standing right at its center, so they're already covered
      // by the region same as anyone else caught in the blast. Applying
      // these directly to them here too would double them up (a stored
      // ActiveEffect on top of the region's live shift).
      const appliedStatDebuffs: AppliedStatDebuffResult[] = [];
      const appliedDamageBuffs: AppliedDamageBuffResult[] = [];
      const appliedStatusEffects: AppliedStatusEffectResult[] = [];
      if (!attackData.areaOfEffect?.enabled) {
        for (const sd of attackData.statDebuffs ?? []) {
          const applied = await applyHitStatDebuff(
            targetActor,
            target.id,
            sd,
            attackData,
            resolvedStatDebuffs.get(sd)
          );
          if (applied) appliedStatDebuffs.push(applied);
        }
        for (const db of attackData.damageBuffs ?? []) {
          const applied = await applyHitDamageBuff(
            targetActor,
            target.id,
            db,
            attackData,
            resolvedDamageBuffs.get(db)
          );
          if (applied) appliedDamageBuffs.push(applied);
        }
        for (const d of attackData.dots ?? []) {
          await applyHitDamageOverTime(
            targetActor,
            target.id,
            d,
            attackData,
            damageResult.damage
          );
        }
      }
      // The region carries (de)buffs and DoT but not status effects, so a
      // remote-placed area (where everyone inside is a direct target) applies
      // those to each target directly.
      if (
        !attackData.areaOfEffect?.enabled ||
        attackData.resolveTargetsAfterRoll
      ) {
        for (const se of attackData.statusEffects ?? []) {
          const applied = await applyHitStatusEffect(
            targetActor,
            target.id,
            se,
            attackData
          );
          if (applied) appliedStatusEffects.push(applied);
        }
      }

      // Build damage modifier display text
      let damageModifiersText = "";
      const modifiers: string[] = [];
      if (damageRankBump !== 0) {
        modifiers.push(
          `Global Bump: ${damageRankBump >= 0 ? "+" : ""}${damageRankBump} CS`
        );
      }
      if (perAttackDamageRankShift !== 0) {
        modifiers.push(
          `Damage CS: ${perAttackDamageRankShift >= 0 ? "+" : ""}${perAttackDamageRankShift} CS`
        );
      }
      if (perAttackDamageBonus > 0) {
        modifiers.push(`Flat Bonus: +${perAttackDamageBonus}`);
      }
      if (modifiers.length > 0) {
        damageModifiersText = `<div style="font-size: 0.75rem; background: #dbeafe; color: #1e40af; padding: 0.15rem 0.4rem; border-radius: 3px; margin: 0.25rem 0;">⚡ Karma Boosts: ${modifiers.join(" • ")}</div>`;
      }

      // Get target's armor rank for armor piercing calculation
      const targetSystem = targetActor.system as any;
      let targetArmorRank: string | undefined;

      // Check for equipped armor items first
      const equippedArmorItems = targetActor.items.filter(
        (item): item is ArmorItem => isArmorItem(item) && item.system.equipped
      );

      if (equippedArmorItems.length > 0) {
        // Use first equipped armor's rank
        targetArmorRank = equippedArmorItems[0].system.rank;
      } else {
        // Fall back to Body Armor power rank
        const bodyArmorPower = (targetSystem.powers || []).find(
          (p: any) =>
            p.name.toLowerCase().replace(/[\s_-]+/g, "") === "bodyarmor"
        );
        if (bodyArmorPower) {
          targetArmorRank = bodyArmorPower.rank;
        }
      }

      // Check if damage should be deferred (for cumulative combo damage)
      if (attackData.deferDamageApplication) {
        // Accumulate damage instead of applying it immediately
        const existingPendingDamage = pendingDamages.find(
          pd =>
            pd.targetActorId === targetActor.id &&
            pd.targetTokenId === target.id
        );

        if (existingPendingDamage) {
          // Add to existing accumulated damage for this target
          existingPendingDamage.totalDamage += damageResult.damage;
          existingPendingDamage.hits.push({
            damage: damageResult.damage,
            powerName: attackData.powerName,
            comboIndex: comboIndex || 1
          });
        } else {
          // Create new pending damage entry
          pendingDamages.push({
            targetActorId: targetActor.id!,
            targetTokenId: target.id,
            targetName: targetActor.name!,
            totalDamage: damageResult.damage,
            // Deferred/cumulative combo damage only supports a single type -
            // a multi-type weapon/power contributes its first listed type.
            damageType: attackData.damageTypes?.[0] ?? attackData.damageType,
            armorPiercing: attackData.armorPiercing,
            armorRank: targetArmorRank,
            targetArmorOnly: attackData.targetArmorOnly,
            leechPercent: attackData.leechPercent,
            powerName: attackData.powerName,
            hits: [
              {
                damage: damageResult.damage,
                powerName: attackData.powerName,
                comboIndex: comboIndex || 1
              }
            ]
          });
        }

        // Build damage deferred text
        let damageApplicationText = `<div style="font-size: 0.8rem; background: #fef3c7; color: #92400e; padding: 0.25rem 0.5rem; border-radius: 3px; margin: 0.25rem 0; font-style: italic;">⏳ Damage accumulated (will apply at end of combo)</div>`;
        damageApplicationText += appliedStatDebuffs
          .map(applied => buildStatModifierHtml(applied))
          .join("");
        damageApplicationText += appliedDamageBuffs
          .map(applied => buildDamageModifierHtml(applied))
          .join("");
        damageApplicationText += appliedStatusEffects
          .map(applied => buildStatusEffectHtml(applied))
          .join("");

        // Build damage modifier display text (for deferred damage)
        let damageModifiersText = "";
        const deferredModifiers: string[] = [];
        if (damageRankBump !== 0) {
          deferredModifiers.push(
            `Global Bump: ${damageRankBump >= 0 ? "+" : ""}${damageRankBump} CS`
          );
        }
        if (perAttackDamageRankShift !== 0) {
          deferredModifiers.push(
            `Damage CS: ${perAttackDamageRankShift >= 0 ? "+" : ""}${perAttackDamageRankShift} CS`
          );
        }
        if (perAttackDamageBonus > 0) {
          deferredModifiers.push(`Flat Bonus: +${perAttackDamageBonus}`);
        }
        if (deferredModifiers.length > 0) {
          damageModifiersText = `<div style="font-size: 0.75rem; background: #dbeafe; color: #1e40af; padding: 0.15rem 0.4rem; border-radius: 3px; margin: 0.25rem 0;">⚡ Karma Boosts: ${deferredModifiers.join(" • ")}</div>`;
        }

        // Continue with combat message display (copied from below with damageApplicationText)
        // Build compact defense info
        let defenseInfo = "";
        const isUltimateBotchDefense =
          defenseResponse &&
          defenseResponse.defenseType === "defend" &&
          defenseResponse._isUltimateBotch === true;

        const defendedWithRoll =
          defenseResponse && defenseResponse.defenseType === "defend";

        if (defendedWithRoll && defenseRoll) {
          if (isUltimateBotchDefense) {
            defenseInfo = `<span style="color: #dc2626; font-weight: 600;">ULTIMATE BOTCH! Attack +2 CS</span>`;
          } else if (damageResult.rankReduction > 0) {
            defenseInfo = `reduced ${damageResult.rankReduction} rank${damageResult.rankReduction > 1 ? "s" : ""}`;
          } else if (damageResult.defenseTier === 0) {
            defenseInfo = `no reduction (White defense)`;
          } else {
            defenseInfo = `no reduction`;
          }
        } else {
          defenseInfo = `undefended`;
        }

        const resultText = attackRoll.getResultText();
        const resultClass = attackRoll.getResultClass();

        // Build comparison note if needed
        let comparisonNote = "";
        if (defendedWithRoll) {
          if (combatComparison.attackTier !== combatComparison.defenseTier) {
            comparisonNote = `<div style="font-size: 0.75rem; font-style: italic; margin: 0.25rem 0; background: #f3f4f6; color: #374151; padding: 0.15rem 0.4rem; border-radius: 3px;">${combatComparison.attackTier > combatComparison.defenseTier ? "Attack" : "Defense"} wins (higher tier)</div>`;
          } else if (
            combatComparison.attackTotal === combatComparison.defenseTotal
          ) {
            comparisonNote = `<div style="font-size: 0.75rem; font-style: italic; margin: 0.25rem 0; background: #f3f4f6; color: #374151; padding: 0.15rem 0.4rem; border-radius: 3px;">Tied - Defense succeeds</div>`;
          }
        }

        // Get colors for attack and defense result badges
        const attackColors = getResultColors(
          combatComparison.attackResultClass
        );
        const defenseColors = getResultColors(
          combatComparison.defenseResultClass
        );

        // Build flags object with proper typing
        const combatFlags: FaseripCombatFlags = {
          combatMessage: true,
          damageMessage: true,
          targetId: targetActor.id!,
          damage: damageResult.damage,
          baseRank: damageResult.baseRank,
          reducedRank: damageResult.reducedRank,
          attackTier: damageResult.attackTier,
          defenseTier: damageResult.defenseTier,
          rankReduction: damageResult.rankReduction,
          attackRoll: combatComparison.attackTotal,
          defenseRoll: defendedWithRoll ? combatComparison.defenseTotal : null,
          resultText,
          resultClass,
          powerName,
          damageType: attackData.damageType
        };

        await ChatMessage.create({
          speaker: ChatMessage.getSpeaker({ actor: attacker }),
          content: `<div class="fsr-combat-message result-${resultClass}">
          <h3 style="margin: 0 0 0.35rem 0; font-size: 0.95rem;">💥 ${powerName || "Attack"} Damage${comboTotal && comboTotal > 1 ? ` (${comboIndex} of ${comboTotal})` : ""} → ${targetActor.name}</h3>
          
          ${
            defendedWithRoll
              ? `<div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.35rem; margin: 0 0 0.35rem 0; font-size: 0.8rem;">
            <div style="text-align: center;">
              <div style="font-weight: 600; background: ${attackColors.background}; color: ${attackColors.color}; padding: 0.15rem 0.4rem; border-radius: 3px;">Attack: ${combatComparison.attackTotal}</div>
              <div class="result-badge ${combatComparison.attackResultClass}" style="padding: 0.15rem 0.4rem; font-size: 0.75rem;">${combatComparison.attackResultText} (T${combatComparison.attackTier})</div>
            </div>
            <div style="text-align: center;">
              <div style="font-weight: 600; background: ${defenseColors.background}; color: ${defenseColors.color}; padding: 0.15rem 0.4rem; border-radius: 3px;">Defense: ${combatComparison.defenseTotal}</div>
              <div class="result-badge ${combatComparison.defenseResultClass}" style="padding: 0.15rem 0.4rem; font-size: 0.75rem;">${combatComparison.defenseResultText} (T${combatComparison.defenseTier})</div>
            </div>
          </div>
          ${comparisonNote}`
              : `<div style="font-size: 0.8rem; background: #f3f4f6; color: #374151; padding: 0.25rem 0.5rem; border-radius: 3px; margin: 0 0 0.35rem 0; font-style: italic;">${targetActor.name} chose not to defend</div>`
          }
          
          <div style="background: rgba(0,0,0,0.05); padding: 0.35rem; border-radius: 3px; margin: 0.35rem 0;">
            <div style="font-size: 0.8rem; margin-bottom: 0.25rem;"><strong>Base:</strong> ${formatRankDisplay(damageResult.baseRank)} • <strong>Defense:</strong> ${defenseInfo}</div>
            <div style="font-size: 0.8rem; margin-bottom: 0.25rem;"><strong>Final:</strong> ${formatRankDisplay(damageResult.reducedRank)} • <strong>Formula:</strong> ${damageResult.formula}</div>
            <div style="font-size: 1.1rem; background: #fee2e2; color: #991b1b; font-weight: bold; margin-top: 0.25rem; padding: 0.25rem 0.5rem; border-radius: 3px;">
              💥 <strong>${damageResult.damage}</strong> damage
            </div>
            ${damageApplicationText}
          </div>
          
          ${damageModifiersText}
          
          <div style="font-size: 0.75rem; font-style: italic; background: #f9fafb; color: #4b5563; padding: 0.15rem 0.4rem; border-radius: 3px;">${damageResult.description}${attackData.damageType ? ` • ${attackData.damageType}` : ""}</div>
        </div>`,
          flags: {
            faserip: combatFlags
          } as Record<string, unknown>
        });

        // Show bonus damage roll if applicable (Red/Ultimate)
        if (damageResult.bonusRoll) {
          await damageResult.bonusRoll.toMessage({
            speaker: ChatMessage.getSpeaker({ actor: attacker }),
            flavor: `<strong>Bonus Damage Roll</strong> (${damageResult.attackTier === 4 ? "Ultimate +5d10" : "Critical +3d6"})`
          });
        }
      } else {
        // Apply damage immediately (normal flow)
        // Multi-type attacks (a weapon/power with more than one damageType)
        // deal the full rolled damage amount in each listed type, soaked
        // independently by matching armor - see DamageComponent.
        const damageComponents: DamageComponent[] | undefined =
          attackData.damageTypes && attackData.damageTypes.length > 1
            ? attackData.damageTypes.map(type => ({
                type,
                amount: damageResult.damage
              }))
            : undefined;

        // Apply damage to target actor via socket (executes on target owner's client)
        const damageApplication = await requestDamageApplication(
          targetActor,
          damageResult.damage,
          attackData.damageType,
          attackData.powerName,
          target.id, // Pass token ID for unlinked tokens
          attackData.armorPiercing, // Pass armor piercing rank
          targetArmorRank, // Pass target's armor rank
          undefined,
          undefined,
          attackData.targetArmorOnly,
          damageComponents
        );

        // Handle case where damage application failed
        if (!damageApplication) {
          console.error(
            "FASERIP Combat | Damage application failed for:",
            targetActor.name,
            "| Damage was:",
            damageResult.damage
          );
          await ChatMessage.create({
            speaker: ChatMessage.getSpeaker({ actor: attacker }),
            content: `<div class="fsr-combat-message" style="background: #fef3c7; border-color: #f59e0b;">
            <p style="color: #92400e; font-weight: 600;">⚠️ Damage application failed for ${targetActor.name}</p>
            <p style="font-size: 0.8rem; color: #78350f;">Check console for details.</p>
          </div>`
          });
          // Continue with chat message even if application failed
        }

        // Build damage application text
        let damageApplicationText = "";
        if (damageApplication) {
          // Check degrading armor setting for display
          let degradingMode =
            (game.settings.get("faserip", "degradingArmor") as string) ??
            "none";
          // Sundering attacks always wear armor down (see applyDamageToActor)
          if (attackData.targetArmorOnly && degradingMode === "none") {
            degradingMode = "full";
          }

          // Show armor-piercing breakdown when it actually reduced armor
          let piercingText = "";
          const pr = damageApplication.piercingResult;
          if (pr && pr.piercingValue > 0) {
            piercingText = `<div style="font-size: 0.75rem; font-style: italic; background: #fee2e2; color: #991b1b; padding: 0.2rem 0.5rem; border-radius: 3px; margin: 0.25rem 0;">Armor Piercing: ${pr.originalArmor} armor − ${pr.piercingValue} AP = ${pr.effectiveArmor} effective armor</div>`;
          }

          if (
            damageApplication.armorDamage > 0 &&
            damageApplication.healthDamage > 0
          ) {
            // Show "remaining" for armor based on degradation mode
            let armorText = "";
            if (degradingMode === "none") {
              armorText = `${damageApplication.armorDamage} absorbed by armor`;
            } else if (degradingMode === "per-hit") {
              armorText = `${damageApplication.armorDamage} to armor (${damageApplication.newArmorValue} remaining, -1 per hit)`;
            } else {
              // "full" mode
              armorText = `${damageApplication.armorDamage} to armor (${damageApplication.newArmorValue} remaining)`;
            }
            damageApplicationText = `${piercingText}<div style="font-size: 0.8rem; background: #fef3c7; color: #92400e; padding: 0.25rem 0.5rem; border-radius: 3px; margin: 0.25rem 0;">${armorText}, ${damageApplication.healthDamage} to health (${damageApplication.newHealthValue} remaining)</div>`;
          } else if (damageApplication.armorDamage > 0) {
            // Show "remaining" based on degradation mode
            let armorText = "";
            if (degradingMode === "none") {
              armorText = `${damageApplication.armorDamage} absorbed by armor`;
            } else if (degradingMode === "per-hit") {
              armorText = `${damageApplication.armorDamage} to armor (${damageApplication.newArmorValue} remaining, -1 per hit)`;
            } else {
              // "full" mode
              armorText = `${damageApplication.armorDamage} to armor (${damageApplication.newArmorValue} remaining)`;
            }
            damageApplicationText = `${piercingText}<div style="font-size: 0.8rem; background: #fef3c7; color: #92400e; padding: 0.25rem 0.5rem; border-radius: 3px; margin: 0.25rem 0;">${armorText}</div>`;
          } else if (damageApplication.healthDamage > 0) {
            damageApplicationText = `${piercingText}<div style="font-size: 0.8rem; background: #fee2e2; color: #991b1b; padding: 0.25rem 0.5rem; border-radius: 3px; margin: 0.25rem 0;">${damageApplication.healthDamage} to health (${damageApplication.newHealthValue} remaining)</div>`;
          }

          // Leech/life-link: heal the attacker for a percentage of the health damage dealt
          const leechHealed = await applyLeechHealing(
            attacker,
            damageApplication.healthDamage,
            attackData.leechPercent
          );
          if (leechHealed > 0) {
            damageApplicationText += `<div style="font-size: 0.8rem; background: #dcfce7; color: #166534; padding: 0.25rem 0.5rem; border-radius: 3px; margin: 0.25rem 0;">🩸 ${attacker.name} leeches ${leechHealed} health</div>`;
          }
        }

        damageApplicationText += appliedStatDebuffs
          .map(applied => buildStatModifierHtml(applied))
          .join("");
        damageApplicationText += appliedDamageBuffs
          .map(applied => buildDamageModifierHtml(applied))
          .join("");
        damageApplicationText += appliedStatusEffects
          .map(applied => buildStatusEffectHtml(applied))
          .join("");

        // Build compact defense info
        let defenseInfo = "";
        const isUltimateBotchDefense =
          defenseResponse &&
          defenseResponse.defenseType === "defend" &&
          defenseResponse._isUltimateBotch === true;

        // Check if defender actually rolled (not takeHit) rather than checking tier
        // This handles botch cases where defenseTier is 0 but they still defended
        const defendedWithRoll =
          defenseResponse && defenseResponse.defenseType === "defend";

        if (defendedWithRoll && defenseRoll) {
          if (isUltimateBotchDefense) {
            defenseInfo = `<span style="color: #dc2626; font-weight: 600;">ULTIMATE BOTCH! Attack +2 CS</span>`;
          } else if (damageResult.rankReduction > 0) {
            defenseInfo = `reduced ${damageResult.rankReduction} rank${damageResult.rankReduction > 1 ? "s" : ""}`;
          } else if (damageResult.defenseTier === 0) {
            defenseInfo = `no reduction (White defense)`;
          } else {
            defenseInfo = `no reduction`;
          }
        } else {
          defenseInfo = `undefended`;
        }

        const resultText = attackRoll.getResultText();
        const resultClass = attackRoll.getResultClass();

        // Build comparison note if needed
        let comparisonNote = "";
        if (defendedWithRoll) {
          if (combatComparison.attackTier !== combatComparison.defenseTier) {
            comparisonNote = `<div style="font-size: 0.75rem; font-style: italic; margin: 0.25rem 0; background: #f3f4f6; color: #374151; padding: 0.15rem 0.4rem; border-radius: 3px;">${combatComparison.attackTier > combatComparison.defenseTier ? "Attack" : "Defense"} wins (higher tier)</div>`;
          } else if (
            combatComparison.attackTotal === combatComparison.defenseTotal
          ) {
            comparisonNote = `<div style="font-size: 0.75rem; font-style: italic; margin: 0.25rem 0; background: #f3f4f6; color: #374151; padding: 0.15rem 0.4rem; border-radius: 3px;">Tied - Defense succeeds</div>`;
          }
        }

        // Get colors for attack and defense result badges
        const attackColors = getResultColors(
          combatComparison.attackResultClass
        );
        const defenseColors = getResultColors(
          combatComparison.defenseResultClass
        );

        // Build flags object with proper typing
        const combatFlags: FaseripCombatFlags = {
          combatMessage: true,
          damageMessage: true,
          targetId: targetActor.id!,
          damage: damageResult.damage,
          baseRank: damageResult.baseRank,
          reducedRank: damageResult.reducedRank,
          attackTier: damageResult.attackTier,
          defenseTier: damageResult.defenseTier,
          rankReduction: damageResult.rankReduction,
          attackRoll: combatComparison.attackTotal,
          defenseRoll: defendedWithRoll ? combatComparison.defenseTotal : null,
          resultText,
          resultClass,
          powerName,
          damageType: attackData.damageType
        };

        await ChatMessage.create({
          speaker: ChatMessage.getSpeaker({ actor: attacker }),
          content: `<div class="fsr-combat-message result-${resultClass}">
          <h3 style="margin: 0 0 0.35rem 0; font-size: 0.95rem;">💥 ${powerName || "Attack"} Damage${comboTotal && comboTotal > 1 ? ` (${comboIndex} of ${comboTotal})` : ""} → ${targetActor.name}</h3>
          
          ${
            defendedWithRoll
              ? `<div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.35rem; margin: 0 0 0.35rem 0; font-size: 0.8rem;">
            <div style="text-align: center;">
              <div style="font-weight: 600; background: ${attackColors.background}; color: ${attackColors.color}; padding: 0.15rem 0.4rem; border-radius: 3px;">Attack: ${combatComparison.attackTotal}</div>
              <div class="result-badge ${combatComparison.attackResultClass}" style="padding: 0.15rem 0.4rem; font-size: 0.75rem;">${combatComparison.attackResultText} (T${combatComparison.attackTier})</div>
            </div>
            <div style="text-align: center;">
              <div style="font-weight: 600; background: ${defenseColors.background}; color: ${defenseColors.color}; padding: 0.15rem 0.4rem; border-radius: 3px;">Defense: ${combatComparison.defenseTotal}</div>
              <div class="result-badge ${combatComparison.defenseResultClass}" style="padding: 0.15rem 0.4rem; font-size: 0.75rem;">${combatComparison.defenseResultText} (T${combatComparison.defenseTier})</div>
            </div>
          </div>
          ${comparisonNote}`
              : `<div style="font-size: 0.8rem; background: #f3f4f6; color: #374151; padding: 0.25rem 0.5rem; border-radius: 3px; margin: 0 0 0.35rem 0; font-style: italic;">${targetActor.name} chose not to defend</div>`
          }
          
          <div style="background: rgba(0,0,0,0.05); padding: 0.35rem; border-radius: 3px; margin: 0.35rem 0;">
            <div style="font-size: 0.8rem; margin-bottom: 0.25rem;"><strong>Base:</strong> ${formatRankDisplay(damageResult.baseRank)} • <strong>Defense:</strong> ${defenseInfo}</div>
            <div style="font-size: 0.8rem; margin-bottom: 0.25rem;"><strong>Final:</strong> ${formatRankDisplay(damageResult.reducedRank)} • <strong>Formula:</strong> ${damageResult.formula}</div>
            <div style="font-size: 1.1rem; background: #fee2e2; color: #991b1b; font-weight: bold; margin-top: 0.25rem; padding: 0.25rem 0.5rem; border-radius: 3px;">
              💥 <strong>${damageResult.damage}</strong> damage
            </div>
            ${damageApplicationText}
          </div>
          
          ${damageModifiersText}
          
          <div style="font-size: 0.75rem; font-style: italic; background: #f9fafb; color: #4b5563; padding: 0.15rem 0.4rem; border-radius: 3px;">${damageResult.description}${attackData.damageType ? ` • ${attackData.damageType}` : ""}</div>
        </div>`,
          flags: {
            faserip: combatFlags
          } as Record<string, unknown>
        });

        // Show bonus damage roll if applicable (Red/Ultimate)
        if (damageResult.bonusRoll) {
          await damageResult.bonusRoll.toMessage({
            speaker: ChatMessage.getSpeaker({ actor: attacker }),
            flavor: `<strong>Bonus Damage Roll</strong> (${damageResult.attackTier === 4 ? "Ultimate +5d10" : "Critical +3d6"})`
          });
        }
      } // End of else block for immediate damage application
    } else if (attackHit && attackData.effectType !== "damage") {
      // See the "damage" branch above for why these are skipped when the
      // weapon has an area-of-effect region - the target is already covered
      // by the region instead.
      const appliedStatDebuffs: AppliedStatDebuffResult[] = [];
      const appliedDamageBuffs: AppliedDamageBuffResult[] = [];
      const appliedStatusEffects: AppliedStatusEffectResult[] = [];
      if (!attackData.areaOfEffect?.enabled) {
        for (const sd of attackData.statDebuffs ?? []) {
          const applied = await applyHitStatDebuff(
            targetActor,
            target.id,
            sd,
            attackData,
            resolvedStatDebuffs.get(sd)
          );
          if (applied) appliedStatDebuffs.push(applied);
        }
        for (const db of attackData.damageBuffs ?? []) {
          const applied = await applyHitDamageBuff(
            targetActor,
            target.id,
            db,
            attackData,
            resolvedDamageBuffs.get(db)
          );
          if (applied) appliedDamageBuffs.push(applied);
        }
        for (const d of attackData.dots ?? []) {
          await applyHitDamageOverTime(targetActor, target.id, d, attackData);
        }
      }
      // The region carries (de)buffs and DoT but not status effects, so a
      // remote-placed area (where everyone inside is a direct target) applies
      // those to each target directly.
      if (
        !attackData.areaOfEffect?.enabled ||
        attackData.resolveTargetsAfterRoll
      ) {
        for (const se of attackData.statusEffects ?? []) {
          const applied = await applyHitStatusEffect(
            targetActor,
            target.id,
            se,
            attackData
          );
          if (applied) appliedStatusEffects.push(applied);
        }
      }

      // Non-damaging attack hit - show result message without damage
      const resultText = attackRoll.getResultText();
      const resultClass = attackRoll.getResultClass();

      // Build compact defense info
      const defendedWithRoll =
        defenseResponse && defenseResponse.defenseType === "defend";

      // Get colors for attack and defense result badges
      const attackColors = getResultColors(combatComparison.attackResultClass);
      const defenseColors = getResultColors(
        combatComparison.defenseResultClass
      );

      // Build comparison note if needed
      let comparisonNote = "";
      if (defendedWithRoll) {
        if (combatComparison.attackTier !== combatComparison.defenseTier) {
          comparisonNote = `<div style="font-size: 0.75rem; font-style: italic; margin: 0.25rem 0; background: #f3f4f6; color: #374151; padding: 0.15rem 0.4rem; border-radius: 3px;">${combatComparison.attackTier > combatComparison.defenseTier ? "Attack" : "Defense"} wins (higher tier)</div>`;
        } else if (
          combatComparison.attackTotal === combatComparison.defenseTotal
        ) {
          comparisonNote = `<div style="font-size: 0.75rem; font-style: italic; margin: 0.25rem 0; background: #f3f4f6; color: #374151; padding: 0.15rem 0.4rem; border-radius: 3px;">Tied - Defense succeeds</div>`;
        }
      }

      await ChatMessage.create({
        speaker: ChatMessage.getSpeaker({ actor: attacker }),
        content: `<div class="fsr-combat-message result-${resultClass}">
          <h3 style="margin: 0 0 0.35rem 0; font-size: 0.95rem;">${powerName || "Attack"}${comboTotal && comboTotal > 1 ? ` (${comboIndex} of ${comboTotal})` : ""} → ${targetActor.name}</h3>
          
          ${
            defendedWithRoll
              ? `<div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.35rem; margin: 0 0 0.35rem 0; font-size: 0.8rem;">
            <div style="text-align: center;">
              <div style="font-weight: 600; background: ${attackColors.background}; color: ${attackColors.color}; padding: 0.15rem 0.4rem; border-radius: 3px;">Attack: ${combatComparison.attackTotal}</div>
              <div class="result-badge ${combatComparison.attackResultClass}" style="padding: 0.15rem 0.4rem; font-size: 0.75rem;">${combatComparison.attackResultText} (T${combatComparison.attackTier})</div>
            </div>
            <div style="text-align: center;">
              <div style="font-weight: 600; background: ${defenseColors.background}; color: ${defenseColors.color}; padding: 0.15rem 0.4rem; border-radius: 3px;">Defense: ${combatComparison.defenseTotal}</div>
              <div class="result-badge ${combatComparison.defenseResultClass}" style="padding: 0.15rem 0.4rem; font-size: 0.75rem;">${combatComparison.defenseResultText} (T${combatComparison.defenseTier})</div>
            </div>
          </div>
          ${comparisonNote}`
              : `<div style="font-size: 0.8rem; background: #f3f4f6; color: #374151; padding: 0.25rem 0.5rem; border-radius: 3px; margin: 0 0 0.35rem 0; font-style: italic;">${targetActor.name} chose not to defend</div>`
          }
          
          <div style="background: rgba(0,0,0,0.05); padding: 0.35rem; border-radius: 3px; margin: 0.35rem 0;">
            <div style="font-size: 1rem; background: #dcfce7; color: #166534; font-weight: bold; padding: 0.25rem 0.5rem; border-radius: 3px; text-align: center;">
              ✅ <strong>${resultText}</strong>
            </div>
            ${appliedStatDebuffs
              .map(applied => buildStatModifierHtml(applied, "margin-top: 0.35rem;"))
              .join("")}
            ${appliedDamageBuffs
              .map(applied => buildDamageModifierHtml(applied, "margin-top: 0.35rem;"))
              .join("")}
            ${appliedStatusEffects
              .map(applied => buildStatusEffectHtml(applied, "margin-top: 0.35rem;"))
              .join("")}
          </div>

          <div style="font-size: 0.75rem; font-style: italic; background: #f9fafb; color: #4b5563; padding: 0.15rem 0.4rem; border-radius: 3px;">Contested roll - no damage dealt</div>
        </div>`
      });
    }
  }

  // Step 4: Show AOE bonus damage roll AFTER all damage cards (if applicable)
  if (sharedBonusRoll && attackData.multiHit) {
    await sharedBonusRoll.toMessage({
      speaker: ChatMessage.getSpeaker({ actor: attacker }),
      flavor: `<strong>Bonus Damage Roll (AOE)</strong> (${sharedBonusIsUltimate ? "Ultimate +5d10" : "Critical +3d6"})`
    });
  }

  // Return the attack roll total and any pending damages (for combo accumulation)
  return {
    attackRollTotal: attackTotal,
    pendingDamages: pendingDamages.length > 0 ? pendingDamages : undefined,
    comboBotchCount: newBotchCount
  };
}

/**
 * Merge deferred entries for the same target so combo damage is applied once.
 * This prevents duplicate "cumulative" chat cards when each combo strike
 * contributes its own pending entry (e.g. multi-arm sets targeting the same token).
 * Only key on target identity — differences in armorPiercing/armorRank between
 * arm weapons should not split the card into multiple entries.
 */
export function mergePendingDamages(
  pendingDamages: PendingDamage[]
): PendingDamage[] {
  const mergedByTarget = new Map<string, PendingDamage>();
  for (const pending of pendingDamages) {
    const key = [pending.targetActorId, pending.targetTokenId || ""].join("::");

    const existing = mergedByTarget.get(key);
    if (!existing) {
      mergedByTarget.set(key, {
        ...pending,
        hits: [...pending.hits]
      });
      continue;
    }

    existing.totalDamage += pending.totalDamage;
    existing.hits.push(...pending.hits);
  }
  return Array.from(mergedByTarget.values());
}

/**
 * Apply accumulated pending damages from a combo attack
 * Call this after all combo attacks are complete to apply cumulative damage to armor
 * @param attacker - The attacking actor
 * @param pendingDamages - Array of pending damages accumulated during combo
 */
export async function applyPendingDamages(
  attacker: FaseripActor,
  pendingDamages: PendingDamage[]
): Promise<void> {
  if (!pendingDamages || pendingDamages.length === 0) {
    return;
  }

  const mergedPendingDamages = mergePendingDamages(pendingDamages);

  // Apply each target's accumulated damage
  for (const pending of mergedPendingDamages) {
    // Find the target actor and token
    // @ts-expect-error - Foundry game.actors collection
    const targetActor = game.actors?.find(
      (a: FaseripActor) => a.id === pending.targetActorId
    ) as FaseripActor | undefined;

    if (!targetActor) {
      console.error(
        "FASERIP Combat | Target actor not found for pending damage:",
        pending.targetActorId
      );
      continue;
    }

    // Apply the total accumulated damage
    const damageApplication = await requestDamageApplication(
      targetActor,
      pending.totalDamage,
      pending.damageType,
      pending.powerName,
      pending.targetTokenId, // Pass token ID for unlinked tokens
      pending.armorPiercing, // Pass armor piercing rank
      pending.armorRank, // Pass target's armor rank
      pending.hits.length, // Pass hit count for per-hit degradation
      pending.hits.map(hit => hit.damage), // Per-hit damage so armor soaks each hit separately
      pending.targetArmorOnly
    );

    // Build summary message showing all hits
    const hitsText = pending.hits
      .map(
        hit =>
          `<li>Hit ${hit.comboIndex}: ${hit.damage} damage${hit.powerName ? ` (${hit.powerName})` : ""}</li>`
      )
      .join("");

    // Check degrading armor setting for display
    let degradingMode =
      (game.settings.get("faserip", "degradingArmor") as string) ?? "none";
    // Sundering attacks always wear armor down (see applyDamageToActor)
    if (pending.targetArmorOnly && degradingMode === "none") {
      degradingMode = "full";
    }
    const hitCount = pending.hits.length;

    let damageApplicationText = "";
    if (damageApplication) {
      // Show armor-piercing breakdown when it actually reduced armor
      let piercingText = "";
      const pr = damageApplication.piercingResult;
      if (pr && pr.piercingValue > 0) {
        piercingText = `<div style="font-size: 0.75rem; font-style: italic; background: #fee2e2; color: #991b1b; padding: 0.2rem 0.5rem; border-radius: 3px; margin: 0.25rem 0;">Armor Piercing: ${pr.originalArmor} armor − ${pr.piercingValue} AP = ${pr.effectiveArmor} effective armor</div>`;
      }

      if (
        damageApplication.armorDamage > 0 &&
        damageApplication.healthDamage > 0
      ) {
        // Show "remaining" for armor based on degradation mode
        let armorText = "";
        if (degradingMode === "none") {
          armorText = `${damageApplication.armorDamage} absorbed by armor`;
        } else if (degradingMode === "per-hit") {
          armorText = `${damageApplication.armorDamage} to armor (${damageApplication.newArmorValue} remaining, -${hitCount} from ${hitCount} hit${hitCount !== 1 ? "s" : ""})`;
        } else {
          // "full" mode
          armorText = `${damageApplication.armorDamage} to armor (${damageApplication.newArmorValue} remaining)`;
        }
        damageApplicationText = `${piercingText}<div style="font-size: 0.85rem; background: #fef3c7; color: #92400e; padding: 0.35rem 0.5rem; border-radius: 3px; margin: 0.35rem 0;">${armorText}, ${damageApplication.healthDamage} to health (${damageApplication.newHealthValue} remaining)</div>`;
      } else if (damageApplication.armorDamage > 0) {
        // Show "remaining" based on degradation mode
        let armorText = "";
        if (degradingMode === "none") {
          armorText = `${damageApplication.armorDamage} absorbed by armor`;
        } else if (degradingMode === "per-hit") {
          armorText = `${damageApplication.armorDamage} to armor (${damageApplication.newArmorValue} remaining, -${hitCount} from ${hitCount} hit${hitCount !== 1 ? "s" : ""})`;
        } else {
          // "full" mode
          armorText = `${damageApplication.armorDamage} to armor (${damageApplication.newArmorValue} remaining)`;
        }
        damageApplicationText = `${piercingText}<div style="font-size: 0.85rem; background: #fef3c7; color: #92400e; padding: 0.35rem 0.5rem; border-radius: 3px; margin: 0.35rem 0;">${armorText}</div>`;
      } else if (damageApplication.healthDamage > 0) {
        damageApplicationText = `${piercingText}<div style="font-size: 0.85rem; background: #fee2e2; color: #991b1b; padding: 0.35rem 0.5rem; border-radius: 3px; margin: 0.35rem 0;">${damageApplication.healthDamage} to health (${damageApplication.newHealthValue} remaining)</div>`;
      }

      // Leech/life-link: heal the attacker for a percentage of the health damage dealt
      const leechHealed = await applyLeechHealing(
        attacker,
        damageApplication.healthDamage,
        pending.leechPercent
      );
      if (leechHealed > 0) {
        damageApplicationText += `<div style="font-size: 0.8rem; background: #dcfce7; color: #166534; padding: 0.25rem 0.5rem; border-radius: 3px; margin: 0.25rem 0;">🩸 ${attacker.name} leeches ${leechHealed} health</div>`;
      }
    }

    // Show cumulative damage message
    await ChatMessage.create({
      speaker: ChatMessage.getSpeaker({ actor: attacker }),
      content: `<div class="fsr-combat-message" style="background: #fee2e2; border-color: #dc2626;">
        <h3 style="margin: 0 0 0.5rem 0; color: #991b1b; font-size: 1rem;">💥 Cumulative Combo Damage → ${pending.targetName}</h3>
        
        <div style="background: rgba(0,0,0,0.05); padding: 0.5rem; border-radius: 3px; margin: 0.35rem 0;">
          <div style="font-size: 0.85rem; margin-bottom: 0.35rem; font-weight: 600;">Individual Hits:</div>
          <ul style="margin: 0; padding-left: 1.5rem; font-size: 0.85rem;">
            ${hitsText}
          </ul>
          <div style="font-size: 1.2rem; background: #991b1b; color: #fca5a5; font-weight: bold; margin-top: 0.5rem; padding: 0.35rem 0.5rem; border-radius: 3px; text-align: center;">
            TOTAL: <strong>${pending.totalDamage}</strong> damage to armor
          </div>
          ${damageApplicationText}
        </div>
        
        <div style="font-size: 0.75rem; font-style: italic; background: #f9fafb; color: #4b5563; padding: 0.25rem 0.5rem; border-radius: 3px; margin-top: 0.35rem;">
          All damage from combo attacks applied cumulatively to armor
        </div>
      </div>`
    });

    // Brief delay before next target
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

/**
 * @deprecated This function is for house rules only
 * Standard FASERIP uses result colors (Red/Yellow/Green/White) to determine effects,
 * not separate damage rolls. Use attack result + power rank instead.
 *
 * Roll damage and show in chat (House Rules Only)
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
// @ts-expect-error - Deprecated function kept for reference, intentionally unused
async function _rollDamage(
  attacker: FaseripActor,
  target: FaseripActor,
  damageFormula: string,
  damageType?: string
): Promise<void> {
  const damageRoll = await Roll.create(damageFormula);
  await damageRoll.evaluate();

  const damageTotal = damageRoll.total || 0;

  let damageTypeText = "";
  if (damageType && damageType !== "none") {
    damageTypeText = `<p><strong>Damage Type:</strong> ${damageType.charAt(0).toUpperCase() + damageType.slice(1)}</p>`;
  }

  // Build flags object with proper typing
  const damageFlags: FaseripDamageRollFlags = {
    damageRoll: true,
    targetId: target.id!,
    damageType
  };

  await ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ actor: attacker }),
    content: `<div class="fsr-damage-roll">
      <h3 style="margin: 0 0 0.5rem 0; font-size: 1rem;">Damage Roll</h3>
      <p style="margin: 0.25rem 0; font-size: 0.9rem;"><strong>Target:</strong> ${target.name}</p>
      ${damageTypeText.replace("<p>", '<p style="margin: 0.25rem 0; font-size: 0.9rem;">').replace("<strong>", '<strong style="font-size: 0.9rem;">')}
      <p style="margin: 0.25rem 0; font-size: 0.9rem;"><strong>Damage:</strong> <span style="color: #ef4444; font-size: 1.1rem; font-weight: bold;">${damageTotal}</span></p>
      <div class="dice-result" style="margin-top: 0.25rem;">
        <div class="dice-formula" style="font-size: 0.85rem;">${damageFormula}</div>
      </div>
    </div>`,
    rolls: [damageRoll],
    flags: {
      faserip: damageFlags
    } as Record<string, unknown>
  });

  // TODO: Apply damage to target (requires damage application system)
}

/**
 * Quick attack with a specific attribute (for macros/token HUD)
 */
export async function quickAttack(
  actor: FaseripActor,
  attributeName: "fighting" | "agility" | "psyche"
): Promise<void> {
  let attackType: "melee" | "ranged" | "psyche";

  switch (attributeName) {
    case "fighting":
      attackType = "melee";
      break;
    case "agility":
      attackType = "ranged";
      break;
    case "psyche":
      attackType = "psyche";
      break;
  }

  await executeCombatAttack({
    attacker: actor,
    attackAttribute: attributeName,
    attackType,
    effectType: "damage"
  });
}
