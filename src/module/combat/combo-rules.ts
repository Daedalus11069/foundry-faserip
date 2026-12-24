/**
 * The native combo rules, as pure functions.
 *
 * These were previously inlined in ActionOptionsDialog.vue. The dialog and the
 * integration API (api/combo.ts) both call them, so a combo is legal, penalised,
 * priced and flagged as exhausting by exactly the same arithmetic whether it is
 * set up in the sheet's dialog or through the API.
 *
 * Nothing here touches Foundry documents; it only needs the rank tables.
 */

import {
  Rank,
  RANK_ORDER,
  RANK_VALUES,
  applyChartShift
} from "../enums";

/** Karma a player may attach to one attack of a combo. */
export interface AttackKarma {
  /** Pre-roll column shifts (dialog allows 0-5). */
  columnShifts: number;
  /** Post-roll result shift in die points (0-100). */
  resultShift: number;
  /** Damage rank column shifts (0-5). */
  damageRankShift: number;
  /** Flat damage bonus (0-100). */
  damageBonus: number;
}

export const NO_KARMA: AttackKarma = Object.freeze({
  columnShifts: 0,
  resultShift: 0,
  damageRankShift: 0,
  damageBonus: 0
});

/** Limits the attack dialog enforces on its inputs. */
export const COMBO_LIMITS = Object.freeze({
  columnShifts: 5,
  resultShift: 100,
  damageRankShift: 5,
  damageBonus: 100,
  manualChartShift: 10,
  damageRankBump: 10
});

/** Rank index at or below which a combo exhausts the attacker (Poor). */
export const EXHAUSTION_RANK_INDEX = 2;

/** Modifiers that apply to every attack of a combo regardless of its position. */
export interface ComboModifiers {
  /** Column shifts from talents / power chart shift. Dialog treats this raw (may be negative). */
  talentCS?: number;
  /** Manual shift with any armor-targeting penalty already subtracted. */
  manualShift?: number;
  /** Attacks already taken this turn before this combo. */
  actionsBefore?: number;
}

/**
 * Column-shift penalty on attack `attackIndex` (0-based).
 *   single attack: free on the first action of a turn, else -(actionsBefore + 1)
 *   combo hit P:   always -(actionsBefore + P), even on the first action
 */
export function attackPenalty(
  actionsBefore: number,
  comboCount: number,
  attackIndex: number
): number {
  if (comboCount === 1) {
    return actionsBefore === 0 ? 0 : -(actionsBefore + 1);
  }
  return -(actionsBefore + (attackIndex + 1));
}

/** Rank an attack is rolled at, before karma unless `columnShifts` is given. */
export function effectiveAttackRank(
  baseRank: Rank,
  opts: {
    penalty: number;
    columnShifts?: number;
    talentCS?: number;
    manualShift?: number;
  }
): Rank {
  // One combined shift, so the chart floor/ceiling is only hit once
  const total =
    opts.penalty +
    (opts.columnShifts ?? 0) +
    (opts.talentCS ?? 0) +
    (opts.manualShift ?? 0);
  return applyChartShift(baseRank, total);
}

/** Longest legal combo: no attack may fall below Feeble. Always at least 1. */
export function maxComboCount(baseRank: Rank, mods: ComboModifiers): number {
  const baseIndex = RANK_ORDER.indexOf(baseRank);
  if (baseIndex === -1) return 1;
  const bonuses = (mods.talentCS ?? 0) + (mods.manualShift ?? 0);
  const effectiveIndex = Math.max(
    0,
    Math.min(RANK_ORDER.length - 1, baseIndex + bonuses)
  );
  // Feeble is index 1; the first hit already costs (actionsBefore + 1)
  return Math.max(1, effectiveIndex - 1 - (mods.actionsBefore ?? 0));
}

/** Whether rolling an attack at `rank` leaves the attacker exhausted (Poor or below). */
export function rankExhausts(rank: Rank): boolean {
  return RANK_ORDER.indexOf(rank) <= EXHAUSTION_RANK_INDEX;
}

/** Whether any attack of a `comboCount`-long combo reaches exhaustion (karma not considered). */
export function comboExhausts(
  baseRank: Rank,
  comboCount: number,
  mods: ComboModifiers
): boolean {
  const actionsBefore = mods.actionsBefore ?? 0;
  for (let i = 0; i < comboCount; i++) {
    const rank = effectiveAttackRank(baseRank, {
      penalty: attackPenalty(actionsBefore, comboCount, i),
      talentCS: mods.talentCS,
      manualShift: mods.manualShift
    });
    if (rankExhausts(rank)) return true;
  }
  return false;
}

/** Karma for `shifts` column shifts measured from the penalised, talent-adjusted rank (min 10). */
function shiftCost(
  baseRank: Rank,
  penalty: number,
  talentCS: number,
  shifts: number
): number {
  if (shifts <= 0) return 0;
  const from = applyChartShift(baseRank, penalty + talentCS);
  const to = applyChartShift(from, shifts);
  const diff = Math.abs((RANK_VALUES[to] || 6) - (RANK_VALUES[from] || 6));
  return Math.max(10, diff);
}

/** Pre-roll column-shift karma for one attack. */
export function preRollKarmaCost(
  baseRank: Rank,
  penalty: number,
  talentCS: number,
  columnShifts: number
): number {
  return shiftCost(baseRank, penalty, talentCS, columnShifts);
}

/** Post-roll result-shift karma: 1:1 per die point, minimum 10. */
export function postRollKarmaCost(resultShift: number): number {
  return resultShift > 0 ? Math.max(10, resultShift) : 0;
}

/** Damage-rank column-shift karma (priced like the pre-roll shift). */
export function damageRankShiftCost(
  baseRank: Rank,
  penalty: number,
  talentCS: number,
  damageRankShift: number
): number {
  return shiftCost(baseRank, penalty, talentCS, damageRankShift);
}

/** Flat damage bonus karma: 1:1, minimum 10. */
export function damageBonusCost(damageBonus: number): number {
  return damageBonus > 0 ? Math.max(10, damageBonus) : 0;
}

/** Karma the dialog charges for the damage part of one attack (the part rollAttribute does not charge). */
export function damageKarmaCost(
  baseRank: Rank,
  penalty: number,
  talentCS: number,
  karma: AttackKarma
): number {
  return (
    damageRankShiftCost(baseRank, penalty, talentCS, karma.damageRankShift) +
    damageBonusCost(karma.damageBonus)
  );
}

/** Total karma the dialog prices one attack at (all four kinds). */
export function attackKarmaCost(
  baseRank: Rank,
  penalty: number,
  talentCS: number,
  karma: AttackKarma
): number {
  return (
    preRollKarmaCost(baseRank, penalty, talentCS, karma.columnShifts) +
    postRollKarmaCost(karma.resultShift) +
    damageKarmaCost(baseRank, penalty, talentCS, karma)
  );
}

export function usesKarma(karma: AttackKarma | undefined): boolean {
  return (
    !!karma &&
    (karma.columnShifts > 0 ||
      karma.resultShift > 0 ||
      karma.damageRankShift > 0 ||
      karma.damageBonus > 0)
  );
}

/**
 * The dialog only lets later attacks of a combo carry karma when the first one
 * does (their inputs are disabled and cleared otherwise).
 */
export function karmaStartsOnFirstAttack(settings: AttackKarma[]): boolean {
  if (settings.length <= 1) return true;
  if (usesKarma(settings[0])) return true;
  return settings.slice(1).every(k => !usesKarma(k));
}
