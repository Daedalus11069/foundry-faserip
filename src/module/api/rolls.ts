/**
 * rollFEAT / rollPower / rollAttack / executePower.
 *
 * These run on the *caller's* client (dice, dialogs and chat cards belong to
 * the user who is acting), so the caller must own the actor (or be GM). They
 * never prompt for karma unless `promptKarma: true`; by default karma is
 * only spent when the request says so (`karma.columnShifts` / `karma.resultShift`).
 * Anything that changes *another* actor (damage, healing, effects) is sent
 * through the mutation dispatcher, so it is authorised and relayed to the GM
 * exactly like a direct applyDamage call.
 */

import { API_ERROR_CODES, ApiError } from "./errors";
import { assertOwnsForRoll, resolveActor } from "./access";
import { emitApiHook } from "./hooks";
import { invokeMutation } from "./dispatcher";
import {
  optBoolean,
  optEnum,
  optNumber,
  optString,
  optStringArray,
  reqString
} from "./validate";
import type { FaseripActor } from "../documents";
import { FaseripRoll } from "../rolling/FaseripRoll";
import { Rank, RANK_VALUES, RollResult, applyChartShift } from "../enums";
import { stringToRank } from "../utils";
import {
  ATTRIBUTE_KEYS,
  getEffectiveAttributeData,
  getDamageBuffShiftForResult,
  getStatDebuffShiftForResult,
  type AttributeKey
} from "../utils/stat-debuffs";
import { getPowerChartShift, isPowersNegated } from "../utils/power-negation";
import { getArmorTargetingAccess } from "../utils/armor-targeting";
import {
  getActionBlockReason,
  getPowerBlockReason
} from "../utils/status-mechanics";
import { isArmorPowerActive } from "../utils/damage-application";
import {
  getActionsThisTurn,
  addActionsThisTurn
} from "../utils/turn-actions-tracker";
import { getCharmanService } from "../charman-service";
import { pickEffects } from "../utils/effects";
import { rollEntryDuration } from "../utils/area-of-effect";
import {
  applyHitDamageBuff,
  applyHitDamageOverTime,
  applyHitStatDebuff,
  applyHitStatusEffect,
  executeCombatAttack,
  type AttackData
} from "../combat/combat-flow";
import type { EffectsData } from "../types/actor-system";

const COLORS = ["green", "yellow", "red"] as const;
type Color = (typeof COLORS)[number];
const COLOR_RANK: Record<string, number> = {
  white: 0,
  green: 1,
  yellow: 2,
  red: 3
};

/* ───────────────────────────── FEAT results ───────────────────────────── */

export interface FeatResult {
  name: string;
  attribute: string | null;
  rank: string;
  baseRank: string;
  targetValue: number;
  chartShift: number;
  /** Raw d100. */
  dieTotal: number;
  /** After post-roll karma - what the Universal Table was read with. */
  total: number;
  /** Universal Table color: "white" | "green" | "yellow" | "red". */
  color: string;
  /** 0 = white, 1 = green, 2 = yellow, 3 = red, 4 = a natural 100. */
  tier: number;
  /** Native chat label: Failure / Half Success / Success / Critical / Botch / ... */
  label: string;
  outcome:
    | "ultimateBotch"
    | "botch"
    | "failure"
    | "partial"
    | "success"
    | "critical"
    | "ultimateCritical";
  /** The color the FEAT had to reach, and whether it did. */
  difficulty: Color;
  passed: boolean;
  botch: boolean;
  critical: boolean;
  /** A temporary "forced result" effect decided the outcome. */
  forced: "critical" | "failure" | null;
  karma: { preRoll: number; postRoll: number; columnShifts: number };
  talents: string[];
  cancelled: false;
}

function describeFeat(
  roll: FaseripRoll,
  extra: {
    name: string;
    attribute: string | null;
    difficulty: Color;
    talents: string[];
  }
): FeatResult {
  const dieTotal = roll.roll.total || 0;
  const total = (roll.modifiedTotal ?? roll.roll.total) || 0;
  const color = roll.result as string;
  const label = roll.getResultText();
  const meta = (roll as any).metadata ?? {};
  const tier = dieTotal === 100 ? 4 : (COLOR_RANK[color] ?? 0);
  const outcome: FeatResult["outcome"] =
    label === "Ultimate Botch!"
      ? "ultimateBotch"
      : label === "Botch"
        ? "botch"
        : label === "Ultimate Critical!"
          ? "ultimateCritical"
          : color === "red"
            ? "critical"
            : color === "yellow"
              ? "success"
              : color === "green"
                ? "partial"
                : "failure";
  return {
    name: extra.name,
    attribute: extra.attribute,
    rank: roll.rank,
    baseRank: roll.baseRank,
    targetValue: roll.targetValue,
    chartShift: roll.chartShift,
    dieTotal,
    total,
    color,
    tier,
    label,
    outcome,
    difficulty: extra.difficulty,
    passed: Math.min(tier, 3) >= COLOR_RANK[extra.difficulty],
    botch: total <= 5,
    critical: tier >= 3,
    forced: roll.forcedOutcome ?? null,
    karma: {
      preRoll: meta.preRollKarma ?? 0,
      postRoll: meta.postRollKarma ?? 0,
      columnShifts: meta.karmaColumnShifts ?? 0
    },
    talents: extra.talents,
    cancelled: false
  };
}

/* ───────────────────────────── shared pieces ───────────────────────────── */

export function normName(s: string): string {
  return s.toLowerCase().replace(/[\s_-]+/g, "");
}

export function resolveTalents(actor: FaseripActor, names: string[] | undefined) {
  const owned: any[] = (actor.system as any).talents ?? [];
  const found: string[] = [];
  let cs = 0;
  for (const wanted of names ?? []) {
    const talent = owned.find(t => normName(t.name) === normName(wanted));
    if (!talent) {
      throw new ApiError(
        API_ERROR_CODES.ITEM_NOT_FOUND,
        `${actor.name} has no talent named "${wanted}".`,
        { talent: wanted, available: owned.map(t => t.name) }
      );
    }
    found.push(talent.name);
    cs += Number(talent.bonus) || 0;
  }
  return { names: found, cs };
}

function parseDifficulty(req: Record<string, any>): Color {
  return optEnum(req, "difficulty", COLORS) ?? "yellow";
}

export function parseKarma(req: Record<string, any>) {
  const k = req.karma;
  if (k === undefined || k === null) return { columnShifts: 0, resultShift: 0 };
  if (typeof k !== "object" || Array.isArray(k)) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      "karma must be { columnShifts?, resultShift? }.",
      { field: "karma" }
    );
  }
  return {
    columnShifts: optNumber(k, "columnShifts", { min: 0, integer: true }) ?? 0,
    resultShift: optNumber(k, "resultShift", { min: 0, integer: true }) ?? 0
  };
}

async function rollWithOptions(
  actor: FaseripActor,
  req: Record<string, any>,
  spec: {
    label: string;
    rank: Rank;
    value: number;
    chartShift: number;
    talents: string[];
    flags?: Record<string, any>;
  }
): Promise<FaseripRoll> {
  const karma = parseKarma(req);
  const prompt = optBoolean(req, "promptKarma") ?? false;
  const showChat = optBoolean(req, "showChat") ?? true;
  return FaseripRoll.rollAttribute(
    spec.label,
    spec.rank,
    spec.value,
    spec.chartShift,
    actor,
    spec.talents.length ? spec.talents : undefined,
    spec.flags,
    // Passing numbers (even 0) tells rollAttribute not to open its karma dialogs
    prompt ? undefined : karma.columnShifts,
    prompt ? undefined : karma.resultShift,
    !showChat,
    0,
    optString(req, "flavor")
  );
}

export function ids(req: Record<string, any>, actor: FaseripActor) {
  return {
    requestId: (req.requestId as string | undefined) ?? null,
    origin: (req.origin as string | undefined) ?? null,
    actorUuid: actor.uuid
  };
}

/* ───────────────────────────── rollFEAT ───────────────────────────── */

/**
 * rollFEAT - a native attribute FEAT. The attribute's rank is the *effective*
 * rank (column-shift modifiers and statuses included); `talents` names the
 * actor's talents that apply, adding their column shifts.
 */
export async function rollFeat(req: Record<string, any>) {
  const actor = await resolveActor(req.actorUuid, "actorUuid");
  assertOwnsForRoll("rollFEAT", actor);
  const attribute = reqString(req, "attribute").toLowerCase() as AttributeKey;
  if (!ATTRIBUTE_KEYS.includes(attribute)) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      `attribute must be one of: ${ATTRIBUTE_KEYS.join(", ")}.`,
      { field: "attribute", received: attribute }
    );
  }
  const data = getEffectiveAttributeData(actor, attribute);
  if (!data) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      `${actor.name} has no ${attribute} in the current form.`,
      { attribute }
    );
  }
  const difficulty = parseDifficulty(req);
  const talents = resolveTalents(actor, optStringArray(req, "talents"));
  const label =
    optString(req, "label") ??
    attribute.charAt(0).toUpperCase() + attribute.slice(1);
  const chartShift =
    (optNumber(req, "chartShift", { integer: true }) ?? 0) + talents.cs;

  const roll = await rollWithOptions(actor, req, {
    label,
    rank: data.rank,
    value: data.value,
    chartShift,
    talents: talents.names
  });
  const feat = describeFeat(roll, {
    name: label,
    attribute,
    difficulty,
    talents: talents.names
  });
  emitApiHook("faserip.featResolved", {
    ...ids(req, actor),
    kind: "attribute",
    feat
  });
  return { success: true, applied: true, error: null, ...ids(req, actor), feat };
}

/* ───────────────────────────── powers ───────────────────────────── */

export function findPower(actor: FaseripActor, req: Record<string, any>): any {
  const powers: any[] = (actor.system as any).powers ?? [];
  const id = optString(req, "powerId");
  const name = optString(req, "powerName");
  if (!id && !name) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      "Give powerId or powerName.",
      { fields: ["powerId", "powerName"] }
    );
  }
  const power = id
    ? powers.find(p => p.id === id)
    : powers.find(p => normName(p.name) === normName(name!));
  if (!power) {
    throw new ApiError(
      API_ERROR_CODES.POWER_NOT_FOUND,
      `${actor.name} has no power ${id ? `with id "${id}"` : `named "${name}"`}.`,
      {
        powerId: id ?? null,
        powerName: name ?? null,
        available: powers.map(p => ({ id: p.id, name: p.name }))
      }
    );
  }
  return power;
}

/** Everything that must hold before a power may be used, with structured errors. */
export function assertPowerUsable(actor: FaseripActor, power: any, withMp: boolean) {
  const system = actor.system as any;
  const formId = system.currentFormId;
  if (power.formIds?.length && !power.formIds.includes(formId)) {
    throw new ApiError(
      API_ERROR_CODES.ACTION_BLOCKED,
      `${power.name} is not active in ${actor.name}'s current form.`,
      { powerId: power.id, formId }
    );
  }
  if (isPowersNegated(actor)) {
    throw new ApiError(
      API_ERROR_CODES.ACTION_BLOCKED,
      `Powers are negated in this area; ${power.name} cannot be used.`,
      { powerId: power.id, reason: "powersNegated" }
    );
  }
  const block = getPowerBlockReason(actor, power);
  if (block) {
    throw new ApiError(
      API_ERROR_CODES.ACTION_BLOCKED,
      `${actor.name} is ${block} and cannot use ${power.name}.`,
      { powerId: power.id, reason: block }
    );
  }
  const mpEnabled = !!game.settings.get("faserip", "mpEnabled");
  const mpCost = mpEnabled && withMp && power.mpCost ? Number(power.mpCost) : 0;
  if (mpCost > 0) {
    const current = system.resources?.mentalPoints?.value ?? 0;
    if (current < mpCost) {
      throw new ApiError(
        API_ERROR_CODES.INSUFFICIENT_RESOURCES,
        `Not enough Mental Points. Required: ${mpCost}, available: ${current}.`,
        { required: mpCost, available: current }
      );
    }
  }
  return { mpCost };
}

export async function spendMp(
  actor: FaseripActor,
  cost: number
): Promise<{ spent: number; remaining: number | null }> {
  const current = (actor.system as any).resources?.mentalPoints?.value ?? null;
  if (cost <= 0) return { spent: 0, remaining: current };
  const next = Math.max(0, (current ?? 0) - cost);
  await actor.update({ "system.resources.mentalPoints.value": next } as any);
  const charman = (actor.system as any).charman;
  if (charman?.username && charman?.characterName) {
    try {
      await getCharmanService().updateMP(
        charman.username,
        charman.characterName,
        next
      );
    } catch {
      // Service not initialised or sync failed - ignore, same as the sheet
    }
  }
  return { spent: cost, remaining: next };
}

export function powerSummary(power: any) {
  const rank = stringToRank(power.rank);
  return {
    id: power.id as string,
    name: power.name as string,
    rank: rank as string,
    value: (power.value || RANK_VALUES[rank] || 6) as number,
    effectType: (power.effectType ?? "none") as string
  };
}

/** The attribute a damage power attacks with (the sheet's mapping). */
export function powerAttackAttribute(
  power: any
): (typeof ATTACK_ATTRIBUTES)[number] {
  return power.attackType === "melee"
    ? "fighting"
    : power.attackType === "psyche"
      ? "psyche"
      : power.attackType === "strength"
        ? "strength"
        : "agility";
}

/** Powers that need canvas interaction and cannot run through the API. */
export function assertPowerRunnable(power: any): void {
  if (
    power.isAura ||
    power.blendIn ||
    power.massEffect?.enabled ||
    power.areaOfEffect?.remote
  ) {
    throw new ApiError(
      API_ERROR_CODES.NOT_SUPPORTED,
      `${power.name} is an aura, Blend In, mass-effect or remote-placed power and needs canvas interaction; use it from the character sheet.`,
      { powerId: power.id }
    );
  }
}

/** rollPower - the power's own FEAT (its rank), with native blocking rules and MP cost. */
export async function rollPower(req: Record<string, any>) {
  const actor = await resolveActor(req.actorUuid, "actorUuid");
  assertOwnsForRoll("rollPower", actor);
  const power = findPower(actor, req);
  const { mpCost } = assertPowerUsable(
    actor,
    power,
    optBoolean(req, "spendMp") ?? true
  );
  const difficulty = parseDifficulty(req);
  const talents = resolveTalents(actor, optStringArray(req, "talents"));
  const summary = powerSummary(power);
  const chartShift =
    getPowerChartShift(actor) +
    talents.cs +
    (optNumber(req, "chartShift", { integer: true }) ?? 0);

  const roll = await rollWithOptions(actor, req, {
    label: optString(req, "label") ?? power.name,
    rank: summary.rank as Rank,
    value: summary.value,
    chartShift,
    talents: talents.names
  });
  const mp = await spendMp(actor, mpCost);
  const feat = describeFeat(roll, {
    name: power.name,
    attribute: null,
    difficulty,
    talents: talents.names
  });
  const payload = { ...ids(req, actor), power: summary, feat, mp };
  emitApiHook("faserip.featResolved", { ...payload, kind: "power" });
  emitApiHook("faserip.powerResolved", { ...payload, executed: false });
  return { success: true, applied: true, error: null, ...payload };
}

/* ───────────────────────────── targets ───────────────────────────── */

export interface ResolvedTarget {
  actor: FaseripActor;
  uuid: string;
  token: any | null;
}

export async function resolveTargets(
  req: Record<string, any>
): Promise<ResolvedTarget[]> {
  const single = optString(req, "targetUuid");
  const uuids = optStringArray(req, "targetUuids") ?? (single ? [single] : []);
  const out: ResolvedTarget[] = [];
  for (const uuid of uuids) {
    const actor = await resolveActor(uuid, "targetUuids");
    const doc: any = await fromUuid(uuid as any);
    const token =
      doc?.documentName === "Token"
        ? (doc.object ?? null)
        : (actor.getActiveTokens?.()[0] ?? null);
    out.push({ actor, uuid: actor.uuid, token });
  }
  return out;
}

export function requireTokens(targets: ResolvedTarget[]) {
  const missing = targets.filter(t => !t.token);
  if (missing.length) {
    throw new ApiError(
      API_ERROR_CODES.TARGET_NOT_FOUND,
      "Native attacks need targets that have a token on the active scene.",
      { targets: missing.map(t => t.uuid) }
    );
  }
}

/* ───────────────────────────── attacks ───────────────────────────── */

/**
 * Armor targeting ("sunder") is gated by a world setting and usually a talent,
 * and costs chart shifts on the attack roll. The sheet's dialog enforces both
 * before the attack starts; the API must too.
 */
export function resolveArmorTargeting(
  actor: FaseripActor,
  requested: boolean | undefined
): { targetArmorOnly: boolean; penalty: number } {
  if (!requested) return { targetArmorOnly: false, penalty: 0 };
  const access = getArmorTargetingAccess(actor);
  if (!access.allowed) {
    throw new ApiError(
      API_ERROR_CODES.ACTION_BLOCKED,
      access.reason ?? "Targeting armor is not available.",
      { reason: "armorTargeting" }
    );
  }
  return { targetArmorOnly: true, penalty: access.penalty };
}

/** Collect faserip.damageApplied events for the targets while `run` executes. */
export async function observeDamage<T>(
  targetUuids: Set<string>,
  run: () => Promise<T>
) {
  const events: any[] = [];
  const handler = (payload: any) => {
    if (targetUuids.has(payload?.targetUuid)) events.push(payload);
  };
  (Hooks as any).on("faserip.damageApplied", handler);
  try {
    const result = await run();
    // Broadcast events from the GM's client can trail the attack's own promise slightly
    await new Promise(resolve => setTimeout(resolve, 100));
    return { result, events };
  } finally {
    (Hooks as any).off("faserip.damageApplied", handler);
  }
}

export function summariseDamageEvents(events: any[]) {
  return events.map(e => ({
    targetUuid: e.targetUuid,
    requestId: e.requestId,
    damageType: e.damageType,
    healthDamage: e.healthDamage,
    armorDamage: e.armorDamage,
    before: { health: e.before?.health, armor: e.before?.armor },
    after: { health: e.after?.health, armor: e.after?.armor }
  }));
}

export function assertCanAttack(actor: FaseripActor, attribute: string) {
  const blocking = ((actor.system as any)?.powers ?? []).find(
    (p: any) => p.armorBlocksAttacks && isArmorPowerActive(p)
  );
  if (blocking) {
    throw new ApiError(
      API_ERROR_CODES.ACTION_BLOCKED,
      `${actor.name} cannot attack while ${blocking.name} is active.`,
      { reason: "armorBlocksAttacks", powerId: blocking.id }
    );
  }
  const reason = getActionBlockReason(actor, {
    physical: attribute !== "psyche"
  });
  if (reason) {
    throw new ApiError(
      API_ERROR_CODES.ACTION_BLOCKED,
      `${actor.name} is ${reason} and cannot attack.`,
      { reason }
    );
  }
}

/** Mirror the sheet: a completed attack counts toward the multiple-action penalty (combat only). */
export async function countAction(actor: FaseripActor, count: number) {
  if (!(game as any).combat || count <= 0) return;
  const system: any = actor.system;
  addActionsThisTurn(system, count);
  await actor.update({ "system.actionsThisTurn": system.actionsThisTurn } as any);
}

export const ATTACK_ATTRIBUTES = ["fighting", "agility", "strength", "psyche"] as const;
export const ATTACK_TYPE: Record<string, AttackData["attackType"]> = {
  fighting: "melee",
  agility: "ranged",
  strength: "strength",
  psyche: "psyche"
};

/** The attack an actor would make with a weapon / unarmed / raw attribute, as the sheet would build it. */
export interface AttackSource {
  kind: "weapon" | "power" | "attribute";
  id: string | null;
  label: string;
  attribute: (typeof ATTACK_ATTRIBUTES)[number];
  attackType: AttackData["attackType"];
  /** Rank the attack dialog and roll start from (the attribute's form rank, or a power's rank). */
  baseRank: Rank;
  damageRank: Rank | null;
  damageTypes: string[];
  armorPiercing: string | null;
  multiHit: boolean;
  effects: Partial<EffectsData>;
  talentNames: string[];
  /** Raw column shift from talents (the dialog uses it as is; the attack only passes positive values on). */
  talentCS: number;
}

/** Weapon (equipped item), unarmed or raw attribute attack - the sheet's non-power attack. */
export function resolveAttackSource(
  actor: FaseripActor,
  req: Record<string, any>
): AttackSource {
  const system = actor.system as any;
  const talents = resolveTalents(actor, optStringArray(req, "talents"));
  let attribute = (optEnum(req, "attribute", ATTACK_ATTRIBUTES) ??
    "fighting") as (typeof ATTACK_ATTRIBUTES)[number];
  let attackType: AttackData["attackType"] = ATTACK_TYPE[attribute];
  let damageRank: Rank | null = null;
  let damageTypes: string[] = optStringArray(req, "damageTypes") ?? [
    "physical"
  ];
  let armorPiercing: string | null = optString(req, "armorPiercing") ?? null;
  let multiHit = optBoolean(req, "multiHit") ?? false;
  let label = optString(req, "label") ?? "Attack";
  let effects: Partial<EffectsData> = {};
  let talentCS = talents.cs;
  const talentNames = [...talents.names];

  const form =
    system.forms?.find((f: any) => f.id === system.currentFormId) ??
    system.forms?.[0];
  const rankOf = (key: string): Rank =>
    stringToRank(form?.attributes?.[key]?.rank ?? Rank.Typical);

  const weaponId = optString(req, "weaponId");
  if (weaponId) {
    const weapon: any = actor.items.get(weaponId);
    if (!weapon || weapon.type !== "weapon") {
      throw new ApiError(
        API_ERROR_CODES.ITEM_NOT_FOUND,
        `${actor.name} has no weapon with id "${weaponId}".`,
        { weaponId }
      );
    }
    if (!weapon.system.equipped) {
      throw new ApiError(
        API_ERROR_CODES.ACTION_BLOCKED,
        `${weapon.name} must be equipped to attack with it.`,
        { weaponId }
      );
    }
    const type = weapon.system.weaponType as "melee" | "ranged" | "thrown";
    attribute = type === "melee" ? "fighting" : "agility";
    attackType = type;
    damageRank =
      type === "ranged"
        ? stringToRank(weapon.system.damageRank || "Typical")
        : applyChartShift(rankOf("strength"), Number(weapon.system.damage) || 0);
    damageTypes = weapon.system.damageTypes?.length
      ? [...weapon.system.damageTypes]
      : ["physical"];
    armorPiercing = weapon.system.armorPiercing || null;
    multiHit = !!weapon.system.multiHit;
    label = weapon.name;
    effects = pickEffects(weapon.system as EffectsData);
    for (const wanted of weapon.system.talents ?? []) {
      const talent = (system.talents ?? []).find(
        (t: any) => normName(t.name) === normName(wanted)
      );
      if (talent && !talentNames.includes(talent.name)) {
        talentNames.push(talent.name);
        talentCS += Number(talent.bonus) || 0;
      }
    }
  }

  const explicitRank = optString(req, "damageRank");
  if (explicitRank) damageRank = stringToRank(explicitRank);
  if (!damageRank) {
    if (attribute === "fighting" || attribute === "strength") {
      damageRank = rankOf("strength");
    } else if (attribute === "psyche") {
      damageRank = rankOf("psyche");
    } else {
      throw new ApiError(
        API_ERROR_CODES.INVALID_REQUEST,
        "An agility (ranged) attack needs a weaponId or an explicit damageRank.",
        { field: "damageRank" }
      );
    }
  }

  return {
    kind: weaponId ? "weapon" : "attribute",
    id: weaponId ?? null,
    label,
    attribute,
    attackType,
    baseRank: rankOf(attribute),
    damageRank,
    damageTypes,
    armorPiercing,
    multiHit,
    effects,
    talentNames,
    talentCS
  };
}

/**
 * rollAttack - a native attack against `targetUuids` (tokens on the active
 * scene): the attack FEAT, the defender's native defense prompt, damage by
 * the Universal Table, and application through the native damage pipeline.
 *
 *   - `weaponId`: attack with an equipped weapon item (its stat, damage rank,
 *     damage types, armor piercing and on-hit effects).
 *   - `powerId` / `powerName`: same as executePower for a damage power.
 *   - otherwise an unarmed/attribute attack: `attribute` (default "fighting")
 *     with damage at the actor's Strength (or Psyche) rank, or `damageRank`.
 *
 * Because the defender decides how to defend, this resolves only when the
 * native defense flow has finished.
 */
export async function rollAttack(req: Record<string, any>) {
  if (optString(req, "powerId") || optString(req, "powerName")) {
    return executePower(req);
  }
  const actor = await resolveActor(req.actorUuid, "actorUuid");
  assertOwnsForRoll("rollAttack", actor);
  const targets = await resolveTargets(req);
  requireTokens(targets);
  const karma = parseKarma(req);
  const source = resolveAttackSource(actor, req);
  const {
    attribute,
    attackType,
    damageTypes,
    armorPiercing,
    multiHit,
    label,
    effects,
    talentCS,
    talentNames
  } = source;
  const damageRank = source.damageRank as Rank;
  const system = actor.system as any;
  const sunder = resolveArmorTargeting(
    actor,
    optBoolean(req, "targetArmorOnly")
  );

  assertCanAttack(actor, attribute);

  const attackData: AttackData = {
    attacker: actor as any,
    targets: targets.map(t => t.token),
    attackAttribute: attribute,
    attackType,
    effectType: "damage",
    powerName: label,
    powerRank: damageRank,
    damageType: damageTypes[0],
    damageTypes,
    armorPiercing,
    targetArmorOnly: sunder.targetArmorOnly || undefined,
    talentNames: talentNames.length ? talentNames : undefined,
    talentCS: talentCS > 0 ? talentCS : undefined,
    // Preset karma values keep the native attack-options dialog from opening
    karmaColumnShifts: karma.columnShifts,
    karmaResultShift: karma.resultShift,
    // Targeting armor costs chart shifts, exactly as in the sheet's dialog
    manualChartShift:
      (optNumber(req, "chartShift", { integer: true }) ?? 0) - sunder.penalty,
    damageRankBump: 0,
    multiHit,
    actionsBeforeThisCombo: getActionsThisTurn(system),
    ...effects
  };

  const { result, events } = await observeDamage(
    new Set(targets.map(t => t.uuid)),
    () => executeCombatAttack(attackData)
  );
  if (result !== null && (optBoolean(req, "countAction") ?? true)) {
    await countAction(actor, 1);
  }

  const payload = {
    ...ids(req, actor),
    attack: {
      label,
      attribute,
      attackType,
      damageRank,
      damageTypes,
      targetUuids: targets.map(t => t.uuid),
      /** Raw total of the attack roll; null when cancelled or fanned out over several targets. */
      rollTotal: result?.attackRollTotal ?? null,
      botched: result ? (result.attackRollTotal ?? 100) <= 5 : false
    },
    damage: summariseDamageEvents(events)
  };
  emitApiHook("faserip.powerResolved", {
    ...payload,
    executed: true,
    kind: "attack"
  });
  return {
    success: true,
    applied: result !== null || events.length > 0,
    error: null,
    ...payload,
    cancelled: result === null && events.length === 0
  };
}

/* ───────────────────────────── executePower ───────────────────────────── */

async function healingAmount(
  power: any,
  roll: FaseripRoll,
  label: string,
  actor: FaseripActor
): Promise<number> {
  const die = roll.roll.total || 0;
  const bonus = async (formula: string, flavor: string) => {
    const bonusRoll = await Roll.create(formula);
    await bonusRoll.evaluate();
    await bonusRoll.toMessage({
      flavor: `${power.name} - ${flavor} ${label} Bonus`,
      speaker: ChatMessage.getSpeaker({ actor })
    });
    return bonusRoll.total || 0;
  };
  if (die === 100) {
    return power.value + (await bonus("5d10", "Ultimate Critical"));
  }
  if (roll.result === RollResult.Red) {
    return power.value + (await bonus("3d6", "Critical"));
  }
  if (roll.result === RollResult.Yellow) return power.value;
  if (roll.result === RollResult.Green) return Math.floor(power.value / 2);
  return 0;
}

/**
 * executePower - run a power's configured mechanics.
 *
 *   effectType "damage":      a native attack with the power (see rollAttack)
 *   effectType "heal-health": the power's FEAT, then healing by result color
 *   effectType "heal-armor":  the power's FEAT, then armor repair by result color
 *   effectType "none":        the power's FEAT, then its configured stat
 *                             debuffs, damage buffs, DoTs and status
 *                             conditions on `targetUuids`
 *
 * Auras, Blend In, mass-effect and remote-placed powers need canvas
 * interaction and are NOT_SUPPORTED here - use the character sheet.
 */
export async function executePower(req: Record<string, any>) {
  const actor = await resolveActor(req.actorUuid, "actorUuid");
  assertOwnsForRoll("executePower", actor);
  const power = findPower(actor, req);
  assertPowerRunnable(power);
  const { mpCost } = assertPowerUsable(
    actor,
    power,
    optBoolean(req, "spendMp") ?? true
  );
  const talents = resolveTalents(actor, optStringArray(req, "talents"));
  const summary = powerSummary(power);
  const rank = summary.rank as Rank;
  const effectType: string = power.effectType ?? "none";
  const targetType: string = power.targetType ?? "any";
  const targets = targetType === "self" ? [] : await resolveTargets(req);
  if (targetType === "others" && targets.length === 0) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      `${power.name} can only target others; give targetUuids.`,
      { field: "targetUuids" }
    );
  }
  const baseCS = getPowerChartShift(actor) + talents.cs;
  const karma = parseKarma(req);
  const manual = optNumber(req, "chartShift", { integer: true }) ?? 0;
  const difficulty = parseDifficulty(req);
  const base = ids(req, actor);

  /* — damage powers: the native attack flow — */
  if (effectType === "damage") {
    const attribute = powerAttackAttribute(power);
    assertCanAttack(actor, attribute);
    requireTokens(targets);
    const sunder = resolveArmorTargeting(
      actor,
      optBoolean(req, "targetArmorOnly")
    );
    const damageTypes: string[] = power.damageTypes?.length
      ? power.damageTypes
      : power.damageType && power.damageType !== "none"
        ? [power.damageType]
        : ["physical"];
    const attackData: AttackData = {
      attacker: actor as any,
      targets: targets.map(t => t.token),
      attackAttribute: attribute,
      attackType: ATTACK_TYPE[attribute],
      effectType: "damage",
      powerName: power.name,
      powerRank: rank,
      damageRoll: `1d${summary.value}`,
      damageType: damageTypes[0],
      damageTypes,
      talentNames: talents.names.length ? talents.names : undefined,
      talentCS: baseCS > 0 ? baseCS : undefined,
      karmaColumnShifts: karma.columnShifts,
      karmaResultShift: karma.resultShift,
      manualChartShift: manual - sunder.penalty,
      damageRankBump: 0,
      targetArmorOnly: sunder.targetArmorOnly || undefined,
      multiHit: !!power.multiHit,
      armorPiercing: power.armorPiercing,
      leechPercent: power.leechPercent || undefined,
      actionsBeforeThisCombo: getActionsThisTurn(actor.system),
      ...pickEffects(power)
    };
    const { result, events } = await observeDamage(
      new Set(targets.map(t => t.uuid)),
      () => executeCombatAttack(attackData)
    );
    let mp = { spent: 0, remaining: null as number | null };
    if (result !== null) {
      mp = await spendMp(actor, mpCost);
      if (optBoolean(req, "countAction") ?? true) await countAction(actor, 1);
    }
    const payload = {
      ...base,
      power: summary,
      feat: null,
      targetUuids: targets.map(t => t.uuid),
      attack: {
        rollTotal: result?.attackRollTotal ?? null,
        botched: result ? (result.attackRollTotal ?? 100) <= 5 : false
      },
      damage: summariseDamageEvents(events),
      mp
    };
    emitApiHook("faserip.powerResolved", { ...payload, executed: true });
    return {
      success: true,
      applied: result !== null || events.length > 0,
      error: null,
      ...payload,
      cancelled: result === null && events.length === 0
    };
  }

  /* — everything else starts with the power's own FEAT — */
  const roll = await rollWithOptions(actor, req, {
    label: optString(req, "label") ?? power.name,
    rank,
    value: summary.value,
    chartShift: baseCS + manual,
    talents: talents.names
  });
  const feat = describeFeat(roll, {
    name: power.name,
    attribute: null,
    difficulty,
    talents: talents.names
  });
  const mp = await spendMp(actor, mpCost);
  const effects: Record<string, any>[] = [];

  if (effectType === "heal-health" || effectType === "heal-armor") {
    const label = effectType === "heal-health" ? "Healing" : "Repair";
    const amount = await healingAmount(power, roll, label, actor);
    const healTargets: ResolvedTarget[] = targets.length
      ? targets
      : [{ actor, uuid: actor.uuid, token: null }];
    if (amount > 0) {
      for (const t of healTargets) {
        const res = await invokeMutation("applyHealing", {
          targetUuid: t.uuid,
          sourceUuid: actor.uuid,
          amount,
          route: effectType === "heal-health" ? "health" : "armor",
          origin: req.origin
        });
        effects.push({
          targetUuid: t.uuid,
          type: effectType,
          amount,
          result: res
        });
      }
    }
  } else {
    for (const t of targets) {
      const tokenId = t.token?.id ?? t.actor.token?.id ?? "";
      const outcome = {
        targetUuid: t.uuid,
        statDebuffs: 0,
        damageBuffs: 0,
        dots: 0,
        statuses: 0
      };
      for (const sd of power.statDebuffs ?? []) {
        if (!sd.enabled) continue;
        const shift = getStatDebuffShiftForResult(
          sd,
          roll.result,
          roll.roll.total || 0
        );
        if (!shift) continue;
        const duration = await rollEntryDuration(sd.durationFormula);
        if (
          await applyHitStatDebuff(
            t.actor,
            tokenId,
            sd,
            { powerName: power.name },
            { chartShift: shift, ...duration }
          )
        ) {
          outcome.statDebuffs++;
        }
      }
      for (const db of power.damageBuffs ?? []) {
        if (!db.enabled) continue;
        const shift = getDamageBuffShiftForResult(
          db,
          roll.result,
          roll.roll.total || 0
        );
        if (!shift) continue;
        const duration = await rollEntryDuration(db.durationFormula);
        if (
          await applyHitDamageBuff(
            t.actor,
            tokenId,
            db,
            { powerName: power.name },
            { chartShift: shift, ...duration }
          )
        ) {
          outcome.damageBuffs++;
        }
      }
      for (const dot of power.dots ?? []) {
        if (!dot.enabled) continue;
        if (
          await applyHitDamageOverTime(t.actor, tokenId, dot, {
            powerName: power.name,
            powerRank: rank
          })
        ) {
          outcome.dots++;
        }
      }
      if (feat.tier >= 1) {
        for (const se of power.statusEffects ?? []) {
          if (!se.enabled) continue;
          if (
            await applyHitStatusEffect(t.actor, tokenId, se, {
              powerName: power.name
            })
          ) {
            outcome.statuses++;
          }
        }
      }
      effects.push(outcome);
    }
  }

  const payload = {
    ...base,
    power: summary,
    feat,
    targetUuids: targets.map(t => t.uuid),
    effects,
    mp
  };
  emitApiHook("faserip.featResolved", { ...payload, kind: "power" });
  emitApiHook("faserip.powerResolved", { ...payload, executed: true });
  return { success: true, applied: true, error: null, ...payload };
}
