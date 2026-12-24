/**
 * getAttackOptions / previewCombo / rollCombo / cancelCombo
 *
 * The native combo workflow, exposed. Nothing here re-implements combat
 * arithmetic:
 *
 *  - legality (maximum length), per-attack penalties, exhaustion and karma
 *    prices come from combat/combo-rules.ts, the same functions the attack
 *    dialog uses;
 *  - each attack is rolled by the native executeComboSequence /
 *    executeCombatAttack, so the defender's own defense prompt, native karma
 *    handling, progressive penalties, botch-breaks-the-combo and cumulative
 *    damage through the armor pipeline are the sheet's own.
 *
 * Like every roll, a combo runs on the *attacker's* client (dice and dialogs
 * belong to the acting player); damage is applied through the same socket path
 * as any native hit, so the defender's owner / the GM handle it.
 */

import { API_ERROR_CODES, ApiError } from "./errors";
import { assertOwnsForRoll, resolveActor } from "./access";
import { emitApiHook } from "./hooks";
import {
  optBoolean,
  optNumber,
  optString,
  optStringArray,
  reqString
} from "./validate";
import type { FaseripActor } from "../documents";
import { Rank } from "../enums";
import { stringToRank } from "../utils";
import { pickEffects } from "../utils/effects";
import { getPowerChartShift } from "../utils/power-negation";
import { getArmorTargetingAccess } from "../utils/armor-targeting";
import {
  applyExhaustionStun,
  getActionsThisTurn
} from "../utils/turn-actions-tracker";
import { getCharmanService } from "../charman-service";
import {
  executeCombatAttack,
  executeComboSequence,
  mergePendingDamages,
  type AttackData,
  type ComboAttackRecord,
  type PendingDamage
} from "../combat/combat-flow";
import {
  COMBO_LIMITS,
  NO_KARMA,
  attackKarmaCost,
  attackPenalty,
  comboExhausts,
  damageKarmaCost,
  effectiveAttackRank,
  karmaStartsOnFirstAttack,
  maxComboCount,
  rankExhausts,
  type AttackKarma
} from "../combat/combo-rules";
import {
  ATTACK_ATTRIBUTES,
  ATTACK_TYPE,
  assertCanAttack,
  assertPowerRunnable,
  assertPowerUsable,
  countAction,
  findPower,
  ids,
  observeDamage,
  powerAttackAttribute,
  powerSummary,
  requireTokens,
  resolveArmorTargeting,
  resolveAttackSource,
  resolveTalents,
  resolveTargets,
  spendMp,
  summariseDamageEvents,
  type AttackSource
} from "./rolls";

/* ───────────────────────────── planning ───────────────────────────── */

interface Issue {
  code: string;
  message: string;
  details: Record<string, unknown>;
}

interface ComboPlan {
  actor: FaseripActor;
  source: AttackSource;
  power: any | null;
  mpCost: number;
  /** The `chartShift` the caller asked for. */
  requestedShift: number;
  /** requestedShift minus any armor-targeting penalty: what the dialog calls effectiveManualShift. */
  manualShift: number;
  targetArmorOnly: boolean;
  armorTargetingPenalty: number;
  damageRankBump: number;
  actionsBefore: number;
  actionsBeforeSource: "request" | "foundry-combat";
  maxCount: number;
  comboCount: number;
  karma: AttackKarma[];
  issues: Issue[];
}

function parseAttackKarma(raw: unknown, index: number): AttackKarma {
  if (raw === undefined || raw === null) return { ...NO_KARMA };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      `attacks[${index}].karma must be an object.`,
      { field: `attacks[${index}].karma` }
    );
  }
  const k = raw as Record<string, any>;
  const num = (key: keyof typeof COMBO_LIMITS & keyof AttackKarma) =>
    optNumber(k, key, { min: 0, max: COMBO_LIMITS[key], integer: true }) ?? 0;
  return {
    columnShifts: num("columnShifts"),
    resultShift: num("resultShift"),
    damageRankShift: num("damageRankShift"),
    damageBonus: num("damageBonus")
  };
}

function parseKarmaList(req: Record<string, any>, comboCount: number) {
  const raw = req.attacks;
  if (raw === undefined || raw === null) return [] as AttackKarma[];
  if (!Array.isArray(raw)) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      "attacks must be an array of { karma } objects, one per attack.",
      { field: "attacks" }
    );
  }
  if (raw.length > comboCount) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      `attacks has ${raw.length} entries but comboCount is ${comboCount}.`,
      { field: "attacks", comboCount }
    );
  }
  return raw.map((entry, i) =>
    parseAttackKarma(entry && typeof entry === "object" ? entry.karma : undefined, i)
  );
}

/**
 * Resolve everything a combo needs. With `strict`, any illegality throws; without
 * (previews) it is collected in `issues` so the caller can see why.
 */
async function resolvePlan(
  req: Record<string, any>,
  strict: boolean
): Promise<ComboPlan> {
  const actor = await resolveActor(req.actorUuid, "actorUuid");
  const system = actor.system as any;
  const issues: Issue[] = [];
  const problem = (
    code: string,
    message: string,
    details: Record<string, unknown> = {}
  ) => {
    if (strict) throw new ApiError(code as any, message, details);
    issues.push({ code, message, details });
  };

  const isPower = !!(optString(req, "powerId") || optString(req, "powerName"));
  const talents = resolveTalents(actor, optStringArray(req, "talents"));
  let source: AttackSource;
  let power: any = null;
  let mpCost = 0;

  if (isPower) {
    power = findPower(actor, req);
    assertPowerRunnable(power);
    if ((power.effectType ?? "none") !== "damage") {
      throw new ApiError(
        API_ERROR_CODES.INVALID_REQUEST,
        `${power.name} is not a damage power; only damage powers can be used in a combo (use executePower).`,
        { powerId: power.id, effectType: power.effectType ?? "none" }
      );
    }
    try {
      mpCost = assertPowerUsable(
        actor,
        power,
        optBoolean(req, "spendMp") ?? true
      ).mpCost;
    } catch (err) {
      if (strict || !(err instanceof ApiError)) throw err;
      issues.push({
        code: err.code,
        message: err.message,
        details: (err.details ?? {}) as Record<string, unknown>
      });
    }
    const attribute = powerAttackAttribute(power);
    const damageTypes: string[] = power.damageTypes?.length
      ? [...power.damageTypes]
      : power.damageType && power.damageType !== "none"
        ? [power.damageType]
        : ["physical"];
    source = {
      kind: "power",
      id: power.id,
      label: power.name,
      attribute,
      attackType: ATTACK_TYPE[attribute],
      baseRank: stringToRank(power.rank),
      damageRank: null,
      damageTypes,
      armorPiercing: power.armorPiercing ?? null,
      multiHit: !!power.multiHit,
      effects: pickEffects(power),
      talentNames: [...talents.names],
      // The sheet's power combo: chart-shift from the power plus any named talents
      talentCS: getPowerChartShift(actor) + talents.cs
    };
  } else {
    source = resolveAttackSource(actor, req);
  }

  const requestedShift =
    optNumber(req, "chartShift", {
      min: -COMBO_LIMITS.manualChartShift,
      max: COMBO_LIMITS.manualChartShift,
      integer: true
    }) ?? 0;
  const sunder = resolveArmorTargeting(
    actor,
    optBoolean(req, "targetArmorOnly")
  );
  const manualShift = requestedShift - sunder.penalty;

  const bump =
    optNumber(req, "damageRankBump", {
      min: -COMBO_LIMITS.damageRankBump,
      max: COMBO_LIMITS.damageRankBump,
      integer: true
    }) ?? 0;
  if (isPower && bump !== 0) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      "damageRankBump does not apply to power combos (the sheet does not apply it either).",
      { field: "damageRankBump" }
    );
  }

  const explicitBefore = optNumber(req, "actionsBefore", {
    min: 0,
    integer: true
  });
  const actionsBefore = explicitBefore ?? getActionsThisTurn(system);

  const mods = {
    talentCS: source.talentCS,
    manualShift,
    actionsBefore
  };
  const maxCount = maxComboCount(source.baseRank, mods);
  const comboCount =
    optNumber(req, "comboCount", { min: 1, integer: true }) ?? 1;
  if (comboCount > maxCount) {
    problem(
      API_ERROR_CODES.ILLEGAL_COMBO,
      `A combo of ${comboCount} is not legal here; the longest is ${maxCount} (no attack may fall below Feeble).`,
      { comboCount, maxComboCount: maxCount }
    );
  }

  const karma = parseKarmaList(req, comboCount);
  while (karma.length < comboCount) karma.push({ ...NO_KARMA });

  if (isPower && karma.some(k => k.damageRankShift > 0 || k.damageBonus > 0)) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      "damageRankShift / damageBonus karma does not apply to power combos (the sheet does not apply it either).",
      { field: "attacks" }
    );
  }
  if (!karmaStartsOnFirstAttack(karma)) {
    problem(
      API_ERROR_CODES.ILLEGAL_COMBO,
      "Karma may only be spent on later attacks of a combo when the first attack spends karma.",
      { rule: "karmaStartsOnFirstAttack" }
    );
  }

  return {
    actor,
    source,
    power,
    mpCost,
    requestedShift,
    manualShift,
    targetArmorOnly: sunder.targetArmorOnly,
    armorTargetingPenalty: sunder.penalty,
    damageRankBump: bump,
    actionsBefore,
    actionsBeforeSource: explicitBefore !== undefined ? "request" : "foundry-combat",
    maxCount,
    comboCount,
    karma,
    issues
  };
}

function plannedAttacks(plan: ComboPlan, comboCount: number, karma: AttackKarma[]) {
  const { source } = plan;
  const mods = {
    talentCS: source.talentCS,
    manualShift: plan.manualShift
  };
  return Array.from({ length: comboCount }, (_, i) => {
    const penalty = attackPenalty(plan.actionsBefore, comboCount, i);
    const rank = effectiveAttackRank(source.baseRank, { penalty, ...mods });
    const k = karma[i] ?? NO_KARMA;
    return {
      attackIndex: i + 1,
      /** Native combo/multiple-action column-shift penalty for this attack. */
      penalty,
      /** What is actually applied: area (multi-hit) attacks are never penalised. */
      appliedPenalty: source.multiHit ? 0 : penalty,
      /** Rank the attack is rolled at, before karma. */
      rank: rank as string,
      exhausts: rankExhausts(rank),
      karma: k,
      karmaCost: attackKarmaCost(
        source.baseRank,
        penalty,
        source.talentCS,
        k
      )
    };
  });
}

function describeSource(plan: ComboPlan) {
  const s = plan.source;
  return {
    kind: s.kind,
    id: s.id,
    label: s.label,
    attribute: s.attribute,
    attackType: s.attackType,
    baseRank: s.baseRank as string,
    damageRank: (s.damageRank ?? (plan.power ? stringToRank(plan.power.rank) : null)) as string | null,
    damageTypes: s.damageTypes,
    armorPiercing: s.armorPiercing,
    multiHit: s.multiHit,
    talents: s.talentNames,
    talentColumnShifts: s.talentCS
  };
}

function availableKarma(actor: FaseripActor): number {
  return Number((actor.system as any).resources?.karma?.value ?? 0);
}

/* ───────────────────────────── getAttackOptions ───────────────────────────── */

/**
 * getAttackOptions - what this actor can attack with right now: equipped
 * weapons, damage powers, and the unarmed / attribute attack types, each with
 * whether it is currently usable and why not.
 */
export async function getAttackOptions(req: Record<string, any>) {
  const actor = await resolveActor(req.actorUuid, "actorUuid");
  const system = actor.system as any;
  const blockers = (attribute: string) => {
    try {
      assertCanAttack(actor, attribute);
      return null;
    } catch (err) {
      return err instanceof ApiError
        ? { code: err.code, message: err.message }
        : { code: API_ERROR_CODES.INTERNAL_ERROR, message: String(err) };
    }
  };
  const describe = (
    label: string,
    attribute: string,
    extra: Record<string, unknown>,
    blocked: { code: string; message: string } | null
  ) => ({
    label,
    attribute,
    ...extra,
    eligible: !blocked,
    blocked
  });

  const weapons = actor.items
    .filter((i: any) => i.type === "weapon")
    .map((item: any) => {
      let blocked: { code: string; message: string } | null = null;
      let src: AttackSource | null = null;
      try {
        src = resolveAttackSource(actor, { weaponId: item.id });
        blocked = blockers(src.attribute);
      } catch (err) {
        blocked =
          err instanceof ApiError
            ? { code: err.code, message: err.message }
            : { code: API_ERROR_CODES.INTERNAL_ERROR, message: String(err) };
      }
      const type = item.system.weaponType as string;
      return describe(
        item.name,
        src?.attribute ?? (type === "melee" ? "fighting" : "agility"),
        {
          kind: "weapon",
          weaponId: item.id,
          weaponType: type,
          equipped: !!item.system.equipped,
          damageRank: (src?.damageRank ?? null) as string | null,
          damageTypes: src?.damageTypes ?? item.system.damageTypes ?? [],
          armorPiercing: src?.armorPiercing ?? null,
          multiHit: !!item.system.multiHit,
          baseRank: (src?.baseRank ?? null) as string | null
        },
        blocked
      );
    });

  const powers = ((system.powers ?? []) as any[])
    .filter(p => (p.effectType ?? "none") === "damage")
    .map(p => {
      let blocked: { code: string; message: string } | null = null;
      try {
        assertPowerRunnable(p);
        assertPowerUsable(actor, p, true);
        blocked = blockers(powerAttackAttribute(p));
      } catch (err) {
        blocked =
          err instanceof ApiError
            ? { code: err.code, message: err.message }
            : { code: API_ERROR_CODES.INTERNAL_ERROR, message: String(err) };
      }
      const summary = powerSummary(p);
      return describe(
        p.name,
        powerAttackAttribute(p),
        {
          kind: "power",
          powerId: p.id,
          rank: summary.rank,
          attackType: ATTACK_TYPE[powerAttackAttribute(p)],
          damageTypes: p.damageTypes?.length ? p.damageTypes : [p.damageType ?? "physical"],
          armorPiercing: p.armorPiercing ?? null,
          multiHit: !!p.multiHit,
          mpCost: Number(p.mpCost) || 0
        },
        blocked
      );
    });

  const unarmed = ATTACK_ATTRIBUTES.map(attribute =>
    describe(
      `${attribute[0].toUpperCase()}${attribute.slice(1)} attack`,
      attribute,
      {
        kind: "attribute",
        attackType: ATTACK_TYPE[attribute],
        // An agility (ranged) attack has no natural damage rank
        needsDamageRank: attribute === "agility"
      },
      blockers(attribute)
    )
  );

  return {
    success: true,
    applied: false,
    error: null,
    actorUuid: actor.uuid,
    weapons,
    powers,
    attributes: unarmed,
    talents: ((system.talents ?? []) as any[]).map(t => ({
      name: t.name as string,
      columnShifts: Number(t.bonus) || 0
    })),
    armorTargeting: getArmorTargetingAccess(actor),
    karma: availableKarma(actor),
    actionsBefore: getActionsThisTurn(system),
    comboLimits: { ...COMBO_LIMITS }
  };
}

/* ───────────────────────────── previewCombo ───────────────────────────── */

/**
 * previewCombo - read-only: whether a combo is legal and what it would cost,
 * using the same rules the attack dialog applies. Never rolls or spends.
 */
export async function previewCombo(req: Record<string, any>) {
  const plan = await resolvePlan(req, false);
  const { source } = plan;
  const mods = {
    talentCS: source.talentCS,
    manualShift: plan.manualShift,
    actionsBefore: plan.actionsBefore
  };

  const byComboCount = Array.from({ length: plan.maxCount }, (_, i) => {
    const count = i + 1;
    return {
      comboCount: count,
      exhausts: comboExhausts(source.baseRank, count, mods),
      attacks: plannedAttacks(plan, count, []).map(a => ({
        attackIndex: a.attackIndex,
        penalty: a.penalty,
        appliedPenalty: a.appliedPenalty,
        rank: a.rank,
        exhausts: a.exhausts
      }))
    };
  });
  const firstExhausting = byComboCount.find(c => c.exhausts)?.comboCount ?? null;

  const requested = plannedAttacks(plan, plan.comboCount, plan.karma);
  const plannedCost = requested.reduce((sum, a) => sum + a.karmaCost, 0);
  const available = availableKarma(plan.actor);
  const mpAvailable = Number(
    (plan.actor.system as any).resources?.mentalPoints?.value ?? 0
  );

  return {
    success: true,
    applied: false,
    error: null,
    actorUuid: plan.actor.uuid,
    legal: plan.issues.length === 0,
    issues: plan.issues,
    source: describeSource(plan),
    modifiers: {
      talentColumnShifts: source.talentCS,
      requestedChartShift: plan.requestedShift,
      effectiveManualShift: plan.manualShift,
      armorTargeting: {
        requested: plan.targetArmorOnly,
        penalty: plan.armorTargetingPenalty,
        access: getArmorTargetingAccess(plan.actor)
      },
      actionsBefore: plan.actionsBefore,
      actionsBeforeSource: plan.actionsBeforeSource
    },
    limits: {
      maxComboCount: plan.maxCount,
      floorRank: Rank.Feeble as string,
      ...COMBO_LIMITS
    },
    requested: {
      comboCount: plan.comboCount,
      exhausts: comboExhausts(source.baseRank, plan.comboCount, mods),
      attacks: requested
    },
    byComboCount,
    exhaustion: {
      thresholdRank: Rank.Poor as string,
      firstExhaustingComboCount: firstExhausting,
      effect:
        "Reaching Poor or below stuns the attacker for the rest of the round (only applied inside a Foundry combat)."
    },
    karma: {
      available,
      plannedCost,
      affordable: plannedCost <= available,
      firstAttackRule: karmaStartsOnFirstAttack(plan.karma)
    },
    mp: {
      cost: plan.mpCost,
      available: mpAvailable
    }
  };
}

/* ───────────────────────────── rollCombo ───────────────────────────── */

const activeCombos = new Map<string, { cancel: boolean }>();

async function spendKarma(actor: FaseripActor, amount: number): Promise<void> {
  if (amount <= 0) return;
  const system = actor.system as any;
  const next = Math.max(0, availableKarma(actor) - amount);
  await actor.update({ "system.resources.karma.value": next } as any);
  const charman = system.charman;
  if (charman?.username && charman?.characterName) {
    try {
      await getCharmanService().updateKarma(
        charman.username,
        charman.characterName,
        next
      );
    } catch {
      // Service not initialised or sync failed - ignore, same as the sheet
    }
  }
}

async function postExhaustionNotice(actor: FaseripActor, combo: boolean) {
  await ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ actor }),
    content: `<div class="fsr-combat-message" style="background: #991b1b; color: #fca5a5; padding: 0.5rem; border-radius: 4px;">
      <strong>⚠️ Exhausted!</strong>
      <p style="margin: 0.25rem 0 0 0; font-size: 0.9rem;">${actor.name} reached Poor rank or below ${combo ? "during this combo " : ""}and cannot dodge for the rest of this round!</p>
    </div>`
  });
}

type AttackStatus = "resolved" | "botched" | "cancelled" | "skipped";

/**
 * rollCombo - declare and resolve a combo against `targetUuids`.
 *
 *   actorUuid, targetUuids         the attacker (caller must own) and tokens on the active scene
 *   weaponId | powerId/powerName | attribute (+ damageRank)   what to attack with (see getAttackOptions)
 *   comboCount                     attacks in the combo (default 1; must not exceed previewCombo's maximum)
 *   attacks: [{ karma }]           per-attack { columnShifts, resultShift, damageRankShift, damageBonus }
 *   chartShift, damageRankBump, targetArmorOnly, talents   as in the attack dialog
 *   actionsBefore                  attacks already taken this turn; defaults to the actor's tracked count
 *                                  inside a Foundry combat and 0 outside it - pass it when an external
 *                                  activation system owns the action count
 *   countAction                    add the completed attacks to the tracked count (default true; a no-op
 *                                  outside a Foundry combat, like the sheet)
 *   requestId                      duplicate protection, and the handle for cancelCombo
 */
export async function rollCombo(req: Record<string, any>) {
  const plan = await resolvePlan(req, true);
  const { actor, source, power } = plan;
  assertOwnsForRoll("rollCombo", actor);
  const targets = await resolveTargets(req);
  if (targets.length === 0) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      "A combo needs at least one target; give targetUuids.",
      { field: "targetUuids" }
    );
  }
  requireTokens(targets);
  assertCanAttack(actor, source.attribute);

  const mods = {
    talentCS: source.talentCS,
    manualShift: plan.manualShift,
    actionsBefore: plan.actionsBefore
  };
  const planned = plannedAttacks(plan, plan.comboCount, plan.karma);
  const plannedCost = planned.reduce((sum, a) => sum + a.karmaCost, 0);
  const karmaBefore = availableKarma(actor);
  if (plannedCost > karmaBefore) {
    throw new ApiError(
      API_ERROR_CODES.INSUFFICIENT_RESOURCES,
      `This combo's karma costs ${plannedCost}; ${actor.name} has ${karmaBefore}.`,
      { required: plannedCost, available: karmaBefore }
    );
  }

  const exhaustsPlanned = comboExhausts(source.baseRank, plan.comboCount, mods);
  const requestId = (req.requestId as string | undefined) ?? null;
  const control = { cancel: false };
  if (requestId) activeCombos.set(requestId, control);

  try {
    // Pre/post-roll karma is charged by the roll itself (rollAttribute). The
    // damage karma is not, so it is charged here, as the sheet does.
    const damageKarma = planned.reduce(
      (sum, a) =>
        sum +
        damageKarmaCost(source.baseRank, a.penalty, source.talentCS, a.karma),
      0
    );
    await spendKarma(actor, damageKarma);

    const buildAttack = (i: number) => {
      const k = plan.karma[i] ?? NO_KARMA;
      const attack: Omit<AttackData, "attacker"> = {
        targets: targets.map(t => t.token),
        attackAttribute: source.attribute,
        attackType: source.attackType,
        effectType: "damage",
        powerName: source.label,
        powerRank: power ? source.baseRank : (source.damageRank as Rank),
        ...(power ? { damageRoll: `1d${powerSummary(power).value}` } : {}),
        // Deferred/cumulative combo damage only honours the first damage type
        damageType: source.damageTypes[0],
        ...(plan.comboCount === 1 || !power
          ? { damageTypes: source.damageTypes }
          : {}),
        armorPiercing: source.armorPiercing,
        talentNames: source.talentNames.length ? source.talentNames : undefined,
        talentCS: source.talentCS > 0 ? source.talentCS : undefined,
        karmaColumnShifts: k.columnShifts,
        karmaResultShift: k.resultShift,
        manualChartShift: plan.manualShift,
        damageRankBump: plan.damageRankBump,
        targetArmorOnly: plan.targetArmorOnly || undefined,
        ...(power
          ? {}
          : {
              perAttackKarma: {
                damageRankShift: k.damageRankShift,
                damageBonus: k.damageBonus
              }
            }),
        multiHit: source.multiHit,
        ...(power ? { leechPercent: power.leechPercent || undefined } : {}),
        ...source.effects
      };
      return { attack, label: source.label };
    };

    const records: ComboAttackRecord[] = [];
    let actionsCompleted = 0;
    let botched = false;
    let cancelled = false;
    let stopped = false;
    let pending: PendingDamage[] = [];

    const { events } = await observeDamage(
      new Set(targets.map(t => t.uuid)),
      async () => {
        if (plan.comboCount > 1) {
          const outcome = await executeComboSequence({
            attacker: actor as any,
            comboCount: plan.comboCount,
            actionsBefore: plan.actionsBefore,
            buildAttack: i => buildAttack(i),
            shouldCancel: () => control.cancel,
            onAttack: r => records.push(r)
          });
          actionsCompleted = outcome.actionsCompleted;
          botched = outcome.botched;
          cancelled = outcome.cancelled;
          stopped = outcome.stoppedByRequest;
          pending = outcome.pendingDamages;
          return;
        }
        // A single attack is not a combo: the sheet rolls it directly, with the
        // single-attack penalty rule and damage applied immediately.
        if (control.cancel) {
          cancelled = true;
          stopped = true;
          return;
        }
        const result = await executeCombatAttack({
          ...buildAttack(0).attack,
          attacker: actor as any,
          actionsBeforeThisCombo: plan.actionsBefore
        });
        const rolled = result !== null && result.attackRollTotal !== null;
        records.push({
          comboIndex: 1,
          armIndex: 0,
          label: source.label,
          rollTotal: result?.attackRollTotal ?? null,
          botched: rolled && (result!.attackRollTotal as number) <= 5,
          cancelled: !rolled,
          hits: []
        });
        cancelled = !rolled;
        botched = rolled && (result!.attackRollTotal as number) <= 5;
        actionsCompleted = rolled ? 1 : 0;
      }
    );

    // Exhaustion: same trigger as the sheet (the planned combo reached Poor or
    // below), but only once an attack was actually rolled.
    let exhaustionApplied = false;
    if (exhaustsPlanned && actionsCompleted > 0) {
      await postExhaustionNotice(actor, plan.comboCount > 1);
      exhaustionApplied = await applyExhaustionStun(actor);
    }

    if (actionsCompleted > 0 && (optBoolean(req, "countAction") ?? true)) {
      await countAction(actor, actionsCompleted);
    }
    const mp =
      power && actionsCompleted > 0
        ? await spendMp(actor, plan.mpCost)
        : { spent: 0, remaining: (actor.system as any).resources?.mentalPoints?.value ?? null };

    const uuidFor = (actorId: string) =>
      targets.find(t => t.actor.id === actorId)?.uuid ?? null;
    const attacks = planned.map(p => {
      const rec = records.find(r => r.comboIndex === p.attackIndex);
      const status: AttackStatus = !rec
        ? "skipped"
        : rec.cancelled
          ? "cancelled"
          : rec.botched
            ? "botched"
            : "resolved";
      return {
        attackIndex: p.attackIndex,
        status,
        penalty: p.penalty,
        appliedPenalty: p.appliedPenalty,
        plannedRank: p.rank,
        karma: p.karma,
        /** Roll total used for botch detection (karma included); null if not rolled. */
        rollTotal: rec?.rollTotal ?? null,
        damage: (rec?.hits ?? []).flatMap(h =>
          h.hits.map(hit => ({
            targetUuid: uuidFor(h.targetActorId),
            damage: hit.damage
          }))
        )
      };
    });

    const cumulative = mergePendingDamages(pending).map(p => ({
      targetUuid: uuidFor(p.targetActorId),
      targetName: p.targetName,
      totalDamage: p.totalDamage,
      hits: p.hits.map(h => ({ attackIndex: h.comboIndex, damage: h.damage }))
    }));

    const status = stopped
      ? "stopped"
      : cancelled
        ? "cancelled"
        : botched
          ? "botched"
          : "completed";
    const karmaAfter = availableKarma(actor);
    const payload = {
      ...ids(req, actor),
      combo: {
        source: describeSource(plan),
        requestedAttacks: plan.comboCount,
        maxComboCount: plan.maxCount,
        actionsBefore: plan.actionsBefore,
        status,
        /** Fewer attacks resolved than were declared (botch, cancel or stop). */
        partial: actionsCompleted < plan.comboCount,
        actionsCompleted,
        botched,
        cancelled,
        attacks,
        exhaustion: {
          reached: exhaustsPlanned,
          triggered: exhaustsPlanned && actionsCompleted > 0,
          stunApplied: exhaustionApplied
        }
      },
      targetUuids: targets.map(t => t.uuid),
      /** Damage accumulated per defender before it was applied (combos of 2+ only). */
      cumulativeDamage: cumulative,
      /** What the native damage pipeline then did to each defender. */
      damage: summariseDamageEvents(events),
      karma: {
        before: karmaBefore,
        after: karmaAfter,
        spent: karmaBefore - karmaAfter,
        planned: plannedCost
      },
      mp
    };
    emitApiHook("faserip.comboResolved", payload);
    return {
      success: true,
      applied: actionsCompleted > 0 || events.length > 0,
      error: null,
      ...payload,
      cancelled: cancelled && actionsCompleted === 0
    };
  } finally {
    if (requestId) activeCombos.delete(requestId);
  }
}

/* ───────────────────────────── cancelCombo ───────────────────────────── */

/**
 * cancelCombo - ask a running combo (by the requestId it was started with) to
 * stop before its next attack. Attacks already rolled keep their damage; the
 * rest are not rolled. An attack that is waiting on a defender's prompt cannot
 * be recalled. Works on the client that started the combo.
 */
export async function cancelCombo(req: Record<string, any>) {
  const requestId = reqString(req, "requestId");
  const control = activeCombos.get(requestId);
  if (control) control.cancel = true;
  return {
    success: true,
    applied: !!control,
    error: null,
    requestId,
    found: !!control
  };
}
