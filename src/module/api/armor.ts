/**
 * Direct armor manipulation (increase / reduce / strip), independent of the
 * world's armor-degradation setting - that setting only governs how *incoming
 * damage* wears armor down, whereas this is an explicit rules effect.
 */

import type { FaseripActor } from "../documents";
import {
  collectArmorLayers,
  getArmorMax,
  getArmorSoak,
  resolveCurrentFormId,
  soakFieldPath,
  soakUpdateKey
} from "../utils/damage-application";

export interface ArmorChange {
  pieceId: string;
  kind: "item" | "power" | "bodyArmor";
  name: string;
  /** 0 = outermost layer. */
  layer: number;
  damageType: string;
  before: number;
  after: number;
  max: number;
}

export interface ArmorAdjustment {
  operation: "reduce" | "increase";
  /** How much was asked for (Infinity-safe: a strip-all is reported as the total stripped). */
  requested: number;
  /** How much actually changed (limited by what was there / each piece's cap). */
  changed: number;
  changes: ArmorChange[];
}

export interface AdjustArmorOptions {
  damageType: string;
  operation: "reduce" | "increase";
  /** `null` with `reduce` strips everything. */
  amount: number | null;
  /** Restrict to one layer (0 = outermost). */
  layer?: number;
  /** Restrict to one piece (armor Item id or armor-granting power id). */
  pieceId?: string;
}

/**
 * Change the armor that soaks `damageType`, outermost layer first, writing
 * each affected Item / power. Returns after every write has completed.
 */
export async function adjustArmor(
  actor: FaseripActor,
  options: AdjustArmorOptions
): Promise<ArmorAdjustment> {
  const system = actor.system as any;
  const formId = resolveCurrentFormId(system);
  const layers = collectArmorLayers(actor, system, formId);
  const { damageType: type, operation } = options;

  let remaining = options.amount === null ? Infinity : options.amount;
  const requested = options.amount === null ? 0 : options.amount;
  const changes: ArmorChange[] = [];
  const itemUpdates: Record<string, unknown>[] = [];
  const powerChanges: Array<{ id: string; path: string; value: number }> = [];

  layers.forEach((pieces, layerIndex) => {
    if (options.layer !== undefined && options.layer !== layerIndex) return;
    for (const piece of pieces) {
      if (options.pieceId !== undefined && options.pieceId !== piece.id) continue;
      if (remaining <= 0) return;

      const before = getArmorSoak(piece.source, type);
      const max = getArmorMax(piece.source as any, type);
      let after = before;
      if (operation === "reduce") {
        after = before - Math.min(remaining, before);
      } else {
        after = before + Math.min(remaining, Math.max(0, max - before));
      }
      const delta = Math.abs(after - before);
      if (delta === 0) continue;
      remaining -= delta;

      if (piece.item) {
        itemUpdates.push({
          _id: piece.item.id,
          [soakUpdateKey(piece.source, type)]: after
        });
      } else {
        powerChanges.push({
          id: piece.id,
          path: soakFieldPath(piece.source, type),
          value: after
        });
      }
      changes.push({
        pieceId: piece.id,
        kind: piece.kind,
        name: piece.name,
        layer: layerIndex,
        damageType: type,
        before,
        after,
        max
      });
    }
  });

  if (itemUpdates.length) {
    await actor.updateEmbeddedDocuments("Item", itemUpdates as any);
  }
  if (powerChanges.length) {
    const powers = foundry.utils.deepClone(system.powers ?? []) as any[];
    for (const change of powerChanges) {
      const power = powers.find(p => p.id === change.id);
      if (power) foundry.utils.setProperty(power, change.path, change.value);
    }
    await actor.update({ "system.powers": powers } as any);
  }
  if (changes.length) {
    // Embedded-document edits don't always re-run the actor's derived data
    // before the next read; make resources.armor reflect what was just written.
    actor.prepareData();
  }

  const changed = changes.reduce((sum, c) => sum + Math.abs(c.after - c.before), 0);
  return { operation, requested: options.amount === null ? changed : requested, changed, changes };
}
