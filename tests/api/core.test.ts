import { setProperty } from "./setup";
import { adjustArmor } from "../../src/module/api/armor";
import { applyDamageToActor } from "../../src/module/utils/damage-application";
import { runOnce, clearIdempotencyCache } from "../../src/module/api/idempotency";
import { attachApiSocket, setRemoteExecutor } from "../../src/module/api/hooks";
import { RANK_ORDER, RANK_VALUES, applyChartShift } from "../../src/module/enums";
import * as rules from "../../src/module/combat/combo-rules";
import { vetRelaySender } from "../../src/module/api/relay-auth";

let failed = 0;
function eq(label: string, got: any, want: any) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
}

function makeActor(armorValue: number, extra: { power?: any } = {}) {
  const item: any = {
    id: "plate", type: "armor", name: "Plate",
    system: { equipped: true, value: armorValue, maxValue: 30, physicalValue: null, physicalMaxValue: null, magicValue: 0, magicMaxValue: 0, mentalValue: 0, mentalMaxValue: 0, layer: 1, typeValues: {}, formIds: [] },
    async update(d: any) { for (const [k, v] of Object.entries(d)) setProperty(this, k, v); }
  };
  const items: any = [item];
  const actor: any = {
    items,
    system: {
      currentFormId: "f",
      forms: [{ id: "f", attributes: {} }],
      powers: extra.power ? [extra.power] : [],
      healthByForm: { f: 100 },
      resources: { health: { value: 100, max: 100 } }
    },
    async updateEmbeddedDocuments(_n: string, updates: any[]) {
      for (const u of updates) { const it = items.find((i: any) => i.id === u._id); for (const [k, v] of Object.entries(u)) if (k !== "_id") setProperty(it, k, v); }
    },
    async update(d: any) { for (const [k, v] of Object.entries(d)) setProperty(this, k, v); },
    prepareData() {},
    async toggleStatusEffect() {}
  };
  const armor = () => item.system.value + (actor.system.powers.find((p: any) => p.name === "Body Armor")?.value ?? 0);
  return { actor, item, armor };
}

const main = async () => {
  // ── Mountain-Hammer acceptance sequence ──
  {
    const { actor, armor } = makeActor(30);
    eq("initial armor", armor(), 30);
    const strip = await adjustArmor(actor, { damageType: "physical", operation: "reduce", amount: 20 });
    eq("strip 20 armor -> 10 remaining", armor(), 10);
    eq("strip changed", strip.changed, 20);

    const direct = await applyDamageToActor({ actor, damage: 40, damageType: "physical", bypassArmor: true, degradingArmorMode: "none" });
    actor.system.healthByForm.f = direct.newHealthValue;
    eq("direct 40 -> health 60", direct.newHealthValue, 60);
    eq("direct 40 -> healthDamage 40", direct.healthDamage, 40);
    eq("direct damage leaves armor alone", armor(), 10);

    const collision = await applyDamageToActor({ actor, damage: 20, damageType: "physical", degradingArmorMode: "none" });
    actor.system.healthByForm.f = collision.newHealthValue;
    eq("collision 20 vs armor 10: absorbed 10", collision.perType.physical.armorDamage, 10);
    eq("collision 20 vs armor 10: 10 health lost", collision.healthDamage, 10);
    eq("health after collision", collision.newHealthValue, 50);

    const extra = await applyDamageToActor({ actor, damage: 10, damageType: "physical", bypassArmor: true, degradingArmorMode: "none" });
    eq("additional direct 10 -> health 40", extra.newHealthValue, 40);
    eq("final armor with degradation disabled", armor(), 10);
  }

  // ── degradation modes still work through the shared path ──
  {
    const { actor, armor } = makeActor(10);
    await applyDamageToActor({ actor, damage: 6, damageType: "physical", degradingArmorMode: "full" });
    eq("full degradation: 6 damage wears armor 10 -> 4", armor(), 4);
  }
  {
    const { actor, armor } = makeActor(10);
    const r = await applyDamageToActor({ actor, damage: 6, damageType: "physical", bypassArmor: true, degradingArmorMode: "full" });
    eq("bypassArmor never degrades armor even in full mode", armor(), 10);
    eq("bypassArmor: all 6 to health", r.healthDamage, 6);
  }

  // ── armor increase respects the cap; strip-all; Body Armor power layer ──
  {
    const { actor, armor } = makeActor(10);
    const up = await adjustArmor(actor, { damageType: "physical", operation: "increase", amount: 50 });
    eq("increase 50 is capped at max 30", armor(), 30);
    eq("increase reports what changed", up.changed, 20);
    const strip = await adjustArmor(actor, { damageType: "physical", operation: "reduce", amount: null });
    eq("strip all -> 0", armor(), 0);
    eq("strip all reports total stripped", strip.requested, 30);
  }
  {
    const power = { id: "ba", name: "Body Armor", value: 15, maxValue: 15, formIds: [] };
    const { actor, armor } = makeActor(10, { power });
    await adjustArmor(actor, { damageType: "physical", operation: "reduce", amount: 20 });
    // outer layer (item, 10) first, then Body Armor (innermost) takes the remaining 10
    eq("reduce spills outermost-first into Body Armor", [actor.system.powers[0].value, armor() - actor.system.powers[0].value], [5, 0]);
  }
  {
    // magic damage only touches magic soak
    const { actor, item } = makeActor(30);
    item.system.magicValue = 8; item.system.magicMaxValue = 8;
    await adjustArmor(actor, { damageType: "magic", operation: "reduce", amount: 5 });
    eq("typed armor: magic reduced, physical untouched", [item.system.magicValue, item.system.value], [3, 30]);
  }

  // ── idempotency ──
  {
    clearIdempotencyCache();
    let runs = 0;
    const exec = async () => { runs++; await new Promise(r => setTimeout(r, 10)); return { success: true, applied: true, n: runs }; };
    const req = { requestId: "r1", targetUuid: "A", amount: 5, origin: "x" };
    const [a, b] = await Promise.all([runOnce("applyDamage", req, exec), runOnce("applyDamage", { ...req, origin: "y" }, exec)]);
    eq("in-flight duplicate executes once", runs, 1);
    eq("duplicate flagged and not applied", [b.duplicate, b.applied, a.duplicate ?? false], [true, false, false]);
    const c = await runOnce("applyDamage", req, exec);
    eq("later duplicate returns cached result", [runs, c.duplicate, (c as any).n], [1, true, 1]);
    let conflict = "";
    try { await runOnce("applyDamage", { ...req, amount: 6 }, exec); } catch (e: any) { conflict = e.code; }
    eq("same requestId, different payload -> conflict", conflict, "REQUEST_ID_CONFLICT");
    const failing = async () => ({ success: false, applied: false });
    await runOnce("applyDamage", { requestId: "r2", amount: 1 }, failing);
    let retried = 0;
    await runOnce("applyDamage", { requestId: "r2", amount: 1 }, async () => { retried++; return { success: true, applied: true }; });
    eq("failed request may be retried with the same id", retried, 1);
    let noId = 0;
    await runOnce("applyDamage", { amount: 1 }, async () => { noId++; return { success: true, applied: true }; });
    await runOnce("applyDamage", { amount: 1 }, async () => { noId++; return { success: true, applied: true }; });
    eq("no requestId -> always executes", noId, 2);
  }

  // ---- GM relay: fail closed on sender identity -------------------------
  {
    const handlers: Record<string, Function> = {};
    attachApiSocket({ register: (n: string, f: Function) => { handlers[n] = f; }, executeForOthers: async () => {} });
    const relay = handlers["faseripApiMutation"];
    const g: any = globalThis;
    const realErr = console.error; console.error = () => {};

    // 1. no sender reported + a user id smuggled in the payload -> refused, executor never runs
    let ran = 0;
    setRemoteExecutor(async () => { ran++; return { success: true, applied: true }; });
    const r1 = await relay.call({}, "applyDamage", { targetUuid: "T" }, "gm-id");
    eq("no sender -> NOT_AUTHORIZED", [r1.success, r1.error?.code], [false, "NOT_AUTHORIZED"]);
    const r1b = await relay.call({ socketdata: {} }, "applyDamage", { targetUuid: "T", userId: "gm-id" });
    eq("empty socketdata -> refused", [r1b.success, r1b.error?.code, ran], [false, "NOT_AUTHORIZED", 0]);
    const r1c = await relay.call({ socketdata: { userId: "  " } }, "applyDamage", {});
    eq("blank sender -> refused", [r1c.success, ran], [false, 0]);

    // 2. reported sender is passed through, and ONLY that id is used
    let seen: any = null;
    setRemoteExecutor(async (id: string) => { seen = id; return { success: true, applied: true }; });
    await relay.call({ socketdata: { userId: "player1" } }, "applyDamage", {}, "gm-id");
    eq("reported sender used, claimed id ignored", seen, "player1");

    // 3. sender vetting on the GM client
    const users: Record<string, any> = {
      p1: { id: "p1", active: true, isGM: false },
      off: { id: "off", active: false, isGM: false },
      gm: { id: "gm", active: true, isGM: true }
    };
    g.game = { ...(g.game ?? {}), user: { isGM: true, id: "gm" }, users: { get: (id: string) => users[id] } };
    const vet = (id: string) => { try { return vetRelaySender(id)?.id; } catch (e: any) { return e.code; } };
    eq("active player accepted", vet("p1"), "p1");
    eq("unknown sender refused", vet("ghost"), "NOT_AUTHORIZED");
    eq("offline sender refused", vet("off"), "NOT_AUTHORIZED");
    eq("GM identity over the relay refused", vet("gm"), "NOT_AUTHORIZED");
    g.game = { ...g.game, user: { isGM: false, id: "p1" } };
    eq("non-GM client refuses to execute relays", vet("p1"), "NOT_AUTHORIZED");
    console.error = realErr;
  }

  // ---- combo rules: identical to the attack dialog's original formulas ----
  {
    // Reference copies of the formulas as they were inlined in ActionOptionsDialog.vue
    const refMax = (base: any, talentCS: number, manual: number, before: number) => {
      const idx = RANK_ORDER.indexOf(base);
      if (idx === -1) return 1;
      const eff = Math.max(0, Math.min(RANK_ORDER.length - 1, idx + talentCS + manual));
      return Math.max(1, eff - 1 - before);
    };
    const refPenalty = (before: number, count: number, i: number) =>
      count === 1 ? (before === 0 ? 0 : -(before + 1)) : -(before + (i + 1));
    const refRank = (base: any, pen: number, cs: number, talent: number, manual: number) =>
      applyChartShift(base, pen + cs + talent + manual);
    const refShiftCost = (base: any, pen: number, talent: number, shifts: number) => {
      const eff = applyChartShift(base, pen + talent);
      const shifted = applyChartShift(eff, shifts);
      return Math.max(10, Math.abs((RANK_VALUES[shifted] || 6) - (RANK_VALUES[eff] || 6)));
    };
    const refExhausts = (base: any, count: number, talent: number, manual: number, before: number) => {
      for (let i = 0; i < count; i++) {
        if (RANK_ORDER.indexOf(refRank(base, refPenalty(before, count, i), 0, talent, manual)) <= 2) return true;
      }
      return false;
    };

    let mismatches = 0, checked = 0;
    const note = (what: string, a: any, b: any) => { checked++; if (a !== b) { mismatches++; if (mismatches < 6) console.log("   mismatch", what, a, b); } };
    for (const base of RANK_ORDER) for (const talent of [-2, 0, 1, 3]) for (const manual of [-3, 0, 2]) for (const before of [0, 1, 2]) {
      const max = rules.maxComboCount(base, { talentCS: talent, manualShift: manual, actionsBefore: before });
      note(`max ${base}`, max, refMax(base, talent, manual, before));
      for (let count = 1; count <= Math.min(max + 1, 6); count++) {
        note(`exhausts ${base}`, rules.comboExhausts(base, count, { talentCS: talent, manualShift: manual, actionsBefore: before }), refExhausts(base, count, talent, manual, before));
        for (let i = 0; i < count; i++) {
          const pen = rules.attackPenalty(before, count, i);
          note("penalty", pen, refPenalty(before, count, i));
          for (const cs of [0, 2]) note("rank", rules.effectiveAttackRank(base, { penalty: pen, columnShifts: cs, talentCS: talent, manualShift: manual }), refRank(base, pen, cs, talent, manual));
          for (const shifts of [1, 3, 5]) {
            note("preRollCost", rules.preRollKarmaCost(base, pen, talent, shifts), refShiftCost(base, pen, talent, shifts));
            note("damageRankShiftCost", rules.damageRankShiftCost(base, pen, talent, shifts), refShiftCost(base, pen, talent, shifts));
          }
        }
      }
    }
    eq(`combo rules match the dialog's formulas (${checked} comparisons)`, mismatches, 0);
    eq("post-roll cost: min 10, else 1:1", [rules.postRollKarmaCost(0), rules.postRollKarmaCost(4), rules.postRollKarmaCost(35)], [0, 10, 35]);
    eq("damage bonus cost: min 10, else 1:1", [rules.damageBonusCost(0), rules.damageBonusCost(7), rules.damageBonusCost(40)], [0, 10, 40]);
    const k = (c: number, r: number, d: number, b: number) => ({ columnShifts: c, resultShift: r, damageRankShift: d, damageBonus: b });
    eq("later karma needs first-attack karma", [
      rules.karmaStartsOnFirstAttack([k(0, 0, 0, 0), k(1, 0, 0, 0)]),
      rules.karmaStartsOnFirstAttack([k(0, 0, 0, 10), k(1, 0, 0, 0)]),
      rules.karmaStartsOnFirstAttack([k(0, 0, 0, 0), k(0, 0, 0, 0)])
    ], [false, true, true]);
    // Feeble floor: a Typical-ranked attacker's longest first-turn combo
    const typical = RANK_ORDER.indexOf("typical" as any);
    eq("max combo is the rank index above Feeble", rules.maxComboCount("typical" as any, { actionsBefore: 0 }), Math.max(1, typical - 1));
    eq("prior actions shorten the combo", rules.maxComboCount("typical" as any, { actionsBefore: 1 }), Math.max(1, typical - 2));
  }

  console.log(failed ? `\n${failed} FAILED` : "\nall passed");
  process.exit(failed ? 1 : 0);
};
main();
