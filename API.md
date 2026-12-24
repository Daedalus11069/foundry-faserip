# FASERIP Integration API

`game.faserip.api` — a versioned, asynchronous API for other Foundry modules
(New Earth Combat is the first consumer).

|                    |                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------- |
| **API version**    | `1.0.0` (independent of the system version; see [Versioning](#versioning-and-compatibility))      |
| **First shipped**  | the first FASERIP build after 1.7.17                                                   |
| **Foundry**        | v13 minimum, v14 verified (same as the system)                                         |
| **Hard dependency**| none. **socketlib** is needed only for the GM relay and cross-client hooks (see below) |

The API is purely additive: it adds no UI, changes no settings, and does nothing
until called. Nothing in it depends on New Earth Combat being installed or enabled.

- [Quick start](#quick-start)
- [Conventions](#conventions)
- [Discovery](#discovery)
- [Priority one — combat](#priority-one--combat)
- [Priority two — effects and abilities](#priority-two--effects-and-abilities)
- [Hooks](#hooks)
- [Authorization](#authorization)
- [Errors](#errors)
- [Worked example: Mountain-Hammer](#worked-example-mountain-hammer)
- [Known limitations](#known-limitations)
- [Versioning and compatibility](#versioning-and-compatibility)

---

## Quick start

```js
const api = game.faserip.api;

// Wait until the system has finished starting
if (!api.isReady()) await new Promise(r => Hooks.once("faserip.ready", r));
if (!api.supports("1.0.0")) throw new Error("FASERIP API too old");

const result = await api.applyDamage({
  sourceUuid: attacker.uuid,
  targetUuid: defender.uuid,
  amount: 40,
  damageType: "physical",
  route: "health",
  origin: "new-earth-combat",
  requestId: crypto.randomUUID()
});

if (!result.success) {
  console.warn(result.error.code, result.error.message);
} else {
  console.log(result.before, "→", result.after);
}
```

`game.faserip.api` exists from Foundry's `init` hook (so you can discover it in
your own `init`/`setup`), but **only call it once `isReady()` is true** — the
`faserip.ready` hook fires once on every client when it is. Hooks are not
replayed, so check `isReady()` first and fall back to the hook.

---

## Conventions

**Every function takes one request object and returns a Promise of a result
object. No function throws.** A failed call resolves to

```ts
{ success: false, applied: false, error: { code, message, details }, requestId, cancelled }
```

Every successful result has the shape

```ts
{
  success: true,    // the request was valid and completed
  applied: boolean, // THIS call changed state (see "Duplicates")
  error: null,
  requestId: string | null,
  ...operation-specific fields
}
```

**Identifiers.** Actors are addressed by **UUID** — `actor.uuid` for a world
actor, `token.document.uuid` or `token.actor.uuid` for a placed token. For an
*unlinked* token, use the token's UUID to act on that token's own copy; the base
actor's UUID acts on the world actor. Read-only functions also accept a bare
UUID string in place of `{ actorUuid }`.

**Common optional fields** on every request: `requestId` (see below) and
`origin` (a free-form string such as `"new-earth-combat"`, echoed in results
and hook payloads).

**Async means authoritative.** A mutating call resolves only after the
documents have been written; reading the actor afterwards sees the new state.

**Persisted vs calculated.** Health is *stored* in `system.healthByForm[formId]`
and the displayed `resources.health.value` is *derived* from it. Results label
this: `getResources` returns `health.value` (calculated) next to
`health.persisted` and `health.byForm` (stored); `getEffectiveRank` returns the
shifted `rank` (calculated) next to `baseRank` (stored). Never write
`system.*` fields directly — use these functions.

### Duplicates (`requestId`)

Every mutating function (and every roll) accepts a `requestId`. The first call
with a given `(function, requestId)` runs. A repeat with an identical payload
**does not run again** and returns the original result with
`applied: false, duplicate: true` — including a repeat that arrives while the
first is still in flight. Reusing a `requestId` for a *different* payload fails
with `REQUEST_ID_CONFLICT`. Only successful results are remembered (for 10
minutes), so a failed request can be retried with the same id. `origin` and
`requestId` themselves are ignored when comparing payloads. Without a
`requestId`, every call runs.

---

## Discovery

| Member                    | Returns                                                                  |
| ------------------------- | ------------------------------------------------------------------------ |
| `api.version`             | `"1.0.0"`                                                                |
| `api.versionInfo`         | `{ major, minor, patch }`                                                |
| `api.isReady()`           | `boolean`                                                                |
| `api.supports("1.0.0")`   | `true` if this API has the same major and is at least that version      |
| `api.capabilities()`      | see below                                                                |

`capabilities()` returns the function table (`tier`, `mutates`, where it runs),
the hook names, the enums that are valid right now (`attributes`,
`damageTypes`, `damageRoutes`, `armorOperations`, `difficulties`, registered
`statuses`, `errorCodes`), `features` (`gmRelay`, `socketlib`,
`idempotentRequests`), and relevant world `settings` (`degradingArmor`:
`"none" | "full" | "per-hit"`, `mentalPoints`).

---

## Priority one — combat

### `rollFEAT(request)`

A native attribute FEAT, using the attribute's **effective** rank (temporary
column shifts, statuses and auras included).

| Field         | Type                              | Notes                                                                |
| ------------- | --------------------------------- | -------------------------------------------------------------------- |
| `actorUuid`   | string, required                  | caller must own the actor (or be GM)                                 |
| `attribute`   | string, required                  | `fighting agility strength endurance reasoning intuition psyche`     |
| `difficulty`  | `"green"｜"yellow"｜"red"`        | color the FEAT must reach to count as `passed`. Default `"yellow"`   |
| `talents`     | string[]                          | names of the actor's talents that apply (adds their column shifts)   |
| `chartShift`  | integer                           | extra column shift                                                   |
| `karma`       | `{ columnShifts?, resultShift? }` | karma to spend. **Never prompts unless `promptKarma: true`**         |
| `promptKarma` | boolean                           | open the native karma dialogs instead                                |
| `showChat`    | boolean                           | native roll card in chat. Default `true`                             |
| `label`       | string                            | name shown on the card                                               |

```js
const r = await api.rollFEAT({ actorUuid: hero.uuid, attribute: "agility", difficulty: "yellow" });
// r.feat → {
//   name: "Agility", attribute: "agility", rank: "Excellent", baseRank: "Excellent",
//   targetValue: 20, chartShift: 0, dieTotal: 63, total: 63,
//   color: "yellow", tier: 2, label: "Success", outcome: "success",
//   difficulty: "yellow", passed: true, botch: false, critical: false,
//   forced: null, karma: { preRoll: 0, postRoll: 0, columnShifts: 0 },
//   talents: [], cancelled: false
// }
```

- `color`: `white | green | yellow | red`. `tier`: 0–3 for those, **4 = natural 100**.
- `outcome`: `ultimateBotch | botch | failure | partial (green) | success (yellow) | critical (red) | ultimateCritical`.
- `passed`: `tier ≥ difficulty` (a natural 100 counts as red).
- `botch`: the (karma-adjusted) total was 1–5. `forced`: a native
  "forced result" effect decided the roll.
- **Cancellation**: if the user cancels a manual-dice entry, the result is
  `{ success: false, cancelled: true, error: { code: "ROLL_CANCELLED" } }`.

### `rollPower(request)`

The power's own FEAT at its rank, with the native rules: power active in the
current form, not negated, no blocking status (stun, silence…), Mental Point
cost checked and spent.

Fields: `actorUuid`, **`powerId` or `powerName`**, plus the optional `difficulty`,
`talents`, `chartShift`, `karma`, `promptKarma`, `showChat`, `label` above, and
`spendMp` (default `true`).

Result: `{ power: { id, name, rank, value, effectType }, feat, mp: { spent, remaining } }`.

### `rollAttack(request)`

A native attack run through the real combat flow: attack FEAT → the defender's
native defense prompt → damage by the Universal Table → application through the
native damage pipeline (armor, resistance, life-link). It resolves when that flow
has finished.

| Field                 | Notes                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------- |
| `actorUuid`           | attacker; caller must own it                                                                 |
| `targetUuids`         | tokens **on the active scene**                                                               |
| `weaponId`            | an *equipped* weapon item id — uses its stat, damage rank, types, piercing, on-hit effects   |
| `powerId`/`powerName` | delegates to `executePower`                                                                  |
| `attribute`           | unarmed/raw attack: `fighting` (default), `agility`, `strength`, `psyche`                    |
| `damageRank`          | rank name; default Strength (melee) or Psyche. **Required** for a raw `agility` attack       |
| `damageTypes`, `armorPiercing`, `multiHit` | raw-attack overrides                                                            |
| `targetArmorOnly`     | needs the armor-targeting talent/setting (`ACTION_BLOCKED` otherwise); its chart-shift penalty is applied |
| `talents`, `chartShift`, `karma`, `showChat`… | as for `rollFEAT`                                                            |
| `countAction`         | add to the actor's `actionsThisTurn` like the sheet does (combat only). Default `true`       |

Result: `{ attack: { label, attribute, attackType, damageRank, damageTypes, targetUuids, rollTotal, botched }, damage: [ { targetUuid, damageType, healthDamage, armorDamage, before, after } ] }`.
`damage` is collected from the `faserip.damageApplied` events the attack produced.
`rollTotal` is `null` when the attack was cancelled or fanned out over several targets.

### Native combos — `getAttackOptions`, `previewCombo`, `rollCombo`, `cancelCombo`

The sheet's combo workflow, through the API. **No combat arithmetic is
re-implemented**: legality, penalties, exhaustion and karma prices come from
`combat/combo-rules.ts` — the same functions the attack dialog now uses — and the
attacks are rolled by the native `executeComboSequence` / `executeCombatAttack`, so
each defender answers their own defense prompt, karma is charged as the sheet
charges it, botches break the combo, and the damage of the hits that landed is
accumulated per defender and applied once through the armor pipeline (cumulative
combo chat card included). A combo runs on the attacker's client, like every roll.

**`getAttackOptions({ actorUuid })`** — what can this actor attack with right now?
Returns `weapons` (id, type, attribute, damage rank/types, armor piercing, equipped),
damage `powers`, the `attributes` attack types (`agility` needs an explicit
`damageRank`), `talents` (name, column shifts), `armorTargeting` access, current
`karma` and `actionsBefore`. Every entry has `eligible` and, when not, `blocked: { code, message }`.

**`previewCombo(request)`** — read-only. Takes the same fields as `rollCombo` and
reports, without rolling or spending anything:

| Result field    | Meaning                                                                                                           |
| --------------- | ----------------------------------------------------------------------------------------------------------------- |
| `legal`, `issues` | whether this exact request would be accepted, and every reason it would not                                     |
| `source`        | what is attacking: attribute, `baseRank`, damage rank/types, piercing, `multiHit`, talents and their column shifts |
| `modifiers`     | talent column shifts, requested and effective chart shift, armor-targeting penalty, `actionsBefore` and where it came from |
| `limits`        | `maxComboCount` (no attack may fall below Feeble) and the dialog's input limits                                    |
| `requested`     | the declared combo, attack by attack: `penalty`, `appliedPenalty` (0 for `multiHit`), `rank`, `exhausts`, `karmaCost` |
| `byComboCount`  | the same plan for **every** legal length, 1…`maxComboCount` — read the exhaustion threshold off this              |
| `exhaustion`    | `firstExhaustingComboCount`: the shortest combo that reaches Poor or below (`null` if none does)                  |
| `karma`, `mp`   | available, `plannedCost`, `affordable`; MP cost for a power                                                        |

**`rollCombo(request)`**

| Field                              | Notes                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `actorUuid`, `targetUuids`         | attacker (caller must own) and defender tokens **on the active scene** (at least one)                    |
| `weaponId` \| `powerId`/`powerName` \| `attribute` (+`damageRank`) | what to attack with — the same selection as `rollAttack`. Powers must be damage powers |
| `comboCount`                       | attacks in the combo; default `1`. Over `maxComboCount` → `ILLEGAL_COMBO` (never silently clamped)       |
| `attacks`                          | `[{ karma: { columnShifts, resultShift, damageRankShift, damageBonus } }]`, one per attack, in order. Limits are the dialog's (5 / 100 / 5 / 100). Later attacks may only carry karma if the first does |
| `chartShift`                       | manual shift, ±10                                                                                       |
| `damageRankBump`                   | weapon/attribute combos only (the sheet does not apply it to powers)                                    |
| `targetArmorOnly`                  | needs the armor-targeting talent/setting; its chart-shift penalty is applied, as in the dialog           |
| `talents`                          | extra talent names, adding their column shifts                                                          |
| `actionsBefore`                    | attacks already taken this turn. Default: the actor's tracked count **inside a Foundry combat, 0 outside it**. Pass it when an external activation system owns the action count |
| `countAction`                      | add the completed attacks to `actionsThisTurn` (default `true`; a no-op outside a Foundry combat, like the sheet) |
| `requestId`                        | duplicate protection, and the handle for `cancelCombo`                                                  |

A one-attack "combo" is rolled as the sheet rolls a single attack (single-attack
penalty rule, damage applied immediately); two or more are a real combo with
deferred, cumulative damage.

Result (`success: true` even when the combo ended early — read `combo.status`):

```js
{
  success, applied, cancelled, requestId, origin, actorUuid,
  combo: {
    source, requestedAttacks, maxComboCount, actionsBefore,
    status,            // "completed" | "botched" | "cancelled" | "stopped"
    partial,           // fewer attacks resolved than declared
    actionsCompleted, botched, cancelled,
    attacks: [{ attackIndex, status /* resolved|botched|cancelled|skipped */,
                penalty, appliedPenalty, plannedRank, karma, rollTotal,
                damage: [{ targetUuid, damage }] }],
    exhaustion: { reached, triggered, stunApplied }
  },
  cumulativeDamage: [{ targetUuid, targetName, totalDamage, hits: [{ attackIndex, damage }] }],
  damage: [ /* what the native pipeline did to each defender, as for rollAttack */ ],
  karma: { before, after, spent, planned },
  mp: { spent, remaining }
}
```

`cumulativeDamage` is what was accumulated per defender *before* the armor
pipeline ran; `damage` is the result of applying it. `rollTotal` is the karma-modified
total used for botch detection (≤ 5 breaks the combo); the individual FEAT color is not
available from the native attack flow.

**`cancelCombo({ requestId })`** — stops a running combo before its next attack.
Hits already rolled keep their damage and are applied; the rest are `skipped` and the
status is `stopped`. It cannot recall an attack already waiting on a defender's
prompt. It acts on the client that started the combo.

**Exhaustion.** If the declared combo reaches Poor or below (`combo.exhaustion.reached`)
and at least one attack was rolled, the attacker is stunned for the round — but, as in
the sheet, **only inside a Foundry combat**. Outside one, `stunApplied` is `false`
and `reached`/`triggered` are your cue to apply your own consequence.

**Karma.** Pre-roll (column shifts) and post-roll (result shift) karma are charged by
the roll itself; damage karma (`damageRankShift`, `damageBonus`) is charged up front,
priced as in the dialog. The combo is refused with `INSUFFICIENT_RESOURCES` if the
dialog's total price exceeds available karma. `karma.spent` is measured, not estimated.

### `applyDamage(request)`

Applies damage through the **same pipeline native combat uses**: per-type armor
soak by layer, the world's armor-degradation setting, resistance powers,
vulnerability, armor piercing, life-link, then the Health write for the
target's current form.

| Field              | Type                              | Notes                                                                                      |
| ------------------ | --------------------------------- | ------------------------------------------------------------------------------------------ |
| `targetUuid`       | string, required                  |                                                                                            |
| `sourceUuid`       | string                            | acting actor. **Required for a player to damage an actor they do not own**                 |
| `amount`           | integer ≥ 0                       | required unless `damageComponents`                                                         |
| `damageType`       | string, default `"physical"`      | `physical fire cold electricity energy radiation sonic acid poison mental magic force`     |
| `damageComponents` | `[{ type, amount }]`              | several damage types in one hit; each soaks against its own armor                          |
| `route`            | `"normal"｜"health"｜"armor"`     | see below. Default `"normal"`                                                              |
| `bypassArmor`      | boolean                           | shorthand for `route: "health"`                                                            |
| `bypassResistance` | boolean                           | also skip resistance powers. Default `false` (resistance is native)                        |
| `armorPiercing`    | rank name                         | native armor piercing                                                                      |
| `hitCount`         | integer                           | hits, for `per-hit` degradation                                                            |
| `showChat`         | boolean                           | post the native resistance / life-link cards. Default `false`                              |

**Routes**

- `normal` — armor soaks first (and degrades per the world setting), resistance applies to what gets through, the rest hits Health.
- `health` — *direct Health damage*: armor is ignored and untouched. Resistance still applies unless `bypassResistance`.
- `armor` — *armor-only damage*: wears armor down (regardless of the degradation setting); Health is untouched. Single damage type.

```js
{
  success: true, applied: true, error: null,
  requestId, origin, sourceUuid, targetUuid,
  route: "health", damageType: "physical",
  before: { health: 100, healthMax: 100, armor: 30, armorMax: 30, formId },
  after:  { health: 60,  healthMax: 100, armor: 30, armorMax: 30, formId },
  requestedDamage: 40,
  healthDamage: 40,       // Health actually lost (excludes life-link redirected to a partner)
  armorDamage: 0,         // armor value actually lost — 0 when degradation is off
  absorbed: 0,            // damage the target did not take: armor soak + resistance
  armorSoaked: 0, resisted: 0, lifeLinkRedirected: 0,
  breakdown: [ { type, requested, armorSoaked, resisted, healthDamage, armorDestroyed, vulnerabilityIncrease, piercing } ],
  status: { unconscious: false, dead: false }
}
```

`before.armor` / `after.armor` is the native armor value (the token's armor bar).
Armor against a specific damage type is reported by `getDefenses`. Health bottoms
out at **−20** (dead); the `dead` status is set/cleared natively.

A `faserip.preDamage` listener can cancel the damage (`CANCELLED`) or adjust
`payload.amount` — see [Hooks](#hooks).

### `applyHealing(request)`

Restores Health of the target's **current form**, never above that form's
maximum; other forms' stored Health is untouched. Reviving above −20 clears
`dead`.

| Field                        | Notes                                                                      |
| ---------------------------- | -------------------------------------------------------------------------- |
| `targetUuid`, `sourceUuid`   | as above                                                                   |
| `amount`                     | integer ≥ 0, required                                                      |
| `route`                      | `"health"` (default) or `"armor"` (repair; caps at each piece's maximum)   |
| `damageType`, `layer`, `pieceId` | `route: "armor"` only — which armor to repair (see `modifyArmor`)      |

Result: `before`, `after`, `formId`, `requestedHealing`, `healed`, `wasted`
(the part lost to the cap), `changes` (armor pieces, for `route: "armor"`).
`applied` is `false` if nothing could be restored.

### `modifyArmor(request)`

Explicit armor changes. **Independent of the degradation setting** — that setting
only governs how *incoming damage* wears armor.

| Field                      | Notes                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| `targetUuid`, `sourceUuid` | as above                                                                                                |
| `operation`                | `"reduce"` (remove `amount`), `"strip"` (like reduce; with **no** `amount` removes all), `"increase"`   |
| `amount`                   | integer ≥ 0 (optional only for `strip`)                                                                 |
| `damageType`               | which armor value to change; default `"physical"`                                                       |
| `layer` / `pieceId`        | narrow to one layer (0 = outermost) or one piece (armor item id / armor-granting power id)              |

Changes run outermost layer first (Body Armor is innermost); `increase` caps each
piece at its own maximum. Result: `before`, `after`, `soak: { before, after }`
(armor against `damageType`), `requested`, `changed`, `changes: [ { pieceId, kind, name, layer, damageType, before, after, max } ]`, and a fresh `resources` snapshot.

### `getResources({ actorUuid })`

```js
{
  actorUuid, name, formId, formName,
  health: { value, max, min: -20, persisted, byForm: { [formId]: n } },
  armor:  { value, max },
  karma, mentalPoints: { value, max } | null,
  status: { unconscious, dead }
}
```

`health.value` is calculated; `health.persisted` and `health.byForm` are what is
stored.

### `getDefenses({ actorUuid, damageType? })`

`{ formId, degradingArmor, armor, soakByType, layers, resistances, vulnerabilities }`.
`layers` is outermost-first; each piece has `{ id, kind: "item"｜"power"｜"bodyArmor", name, uuid, soak: { [type]: { value, max } } }`.
`soakByType` is the summed soak per damage type. `resistances` / `vulnerabilities` list the active powers.

### `getActorState({ actorUuid })`

One structured snapshot: `forms`, `resources`, `defenses`, `ranks`, `powers`,
`talents`, `statuses`, `counters`, `flags`.

---

## Priority two — effects and abilities

### `getPowers({ actorUuid, includeInactive? })` / `getTalents({ actorUuid })`

Powers: `{ id, name, rank, value, effectType, attackType, damageTypes, armorPiercing, mpCost, targetType, multiHit, isAura, grantsArmor, resistanceType, vulnerabilityType, activeInCurrentForm, formIds, … }`.
By default only powers active in the current form are listed. Talents are returned
separately: `{ id, name, bonus, description, grantsDualWield }`.

### `executePower(request)`

Runs a power's configured mechanics (same targeting/blocking/MP rules as `rollPower`):

| `effectType`  | What happens                                                                                 |
| ------------- | -------------------------------------------------------------------------------------------- |
| `damage`      | a native attack with the power (as `rollAttack`); needs `targetUuids` with tokens            |
| `heal-health` | the power's FEAT, then healing by result color (Green ½, Yellow full, Red +3d6, 100 +5d10)   |
| `heal-armor`  | the same, repairing armor                                                                    |
| `none`        | the FEAT, then its configured stat debuffs, damage buffs, DoTs and status conditions         |

Healing and effects on other actors go through the normal authorization / GM
relay. **Auras, Blend In, mass-effect and remote-placed powers return
`NOT_SUPPORTED`** — they need canvas interaction.

### `applyStatus(request)` / `removeStatus(request)` / `getStatuses(request)`

`applyStatus`: `targetUuid`, `statusId` (a registered status — see
`capabilities().enums.statuses`), `rounds` (default 1) or `indefinite: true`,
optional `sourceId`, `sourceName`, `sourceUuid`, `stack`.

Effects carry an optional caller-supplied **`sourceId`** so overlapping effects
from different sources are independent: re-applying the same status with the same
`sourceId` **refreshes** that one effect; a different `sourceId` (or `stack: true`)
adds another. Result: `{ created, refreshed, effect: { effectId, uuid, kind, statusId, roundsRemaining, indefinite, sourceId, … } }`.

`removeStatus`: address one effect by `effectId`, or all that match `statusId`
and/or `sourceId`. Matching nothing is `EFFECT_NOT_FOUND`. Result: `{ removed: [effect…] }`.

`getStatuses({ actorUuid, kind?, statusId?, sourceId?, attribute? })` →
`{ statuses: [ … ] }` — every faserip effect and status, native or API-applied
(`viaApi` tells you which). `kind`: `status | stat | damage | incoming | dot | roll | forcedResult | other`.

### `applyRankModifier(request)` / `removeRankModifier(request)` / `getEffectiveRank(request)`

`applyRankModifier`: `targetUuid`, `attribute`, `chartShift` (signed integer ≠ 0),
`rounds` (default 1) or `indefinite: true`, optional `sourceId`, `sourceName`,
`stack`. Or make it **single-use** with `trigger: "nextAttack" | "nextDodge" | "nextAction"`
(and `uses`): it is consumed by the next matching roll instead of changing the
rank passively. Re-applying with the same `sourceId` + `attribute` updates that
modifier instead of stacking. Result: `{ modifier, effectiveRank: { before, after } }`.

`removeRankModifier`: `effectId` (or `modifierId`), or `sourceId` [+ `attribute`].
Result: `{ removed, effectiveRanks: { before, after } }`.

`getEffectiveRank({ actorUuid, attribute? })` →
`{ ranks: { agility: { rank, rankLabel, value, baseRank, baseValue, totalShift, modifiers: [ { id, source, chartShift } ] } } }`.

### `getActionCounters` / `setActionCounters`

`getActionCounters({ actorUuid })` → `{ actionsThisTurn, inCombat, nextAttackPenalty, exhausted }`.
`setActionCounters({ actorUuid, actionsThisTurn? | delta? })` sets or adjusts the
count (never below 0); the caller must own the actor. The penalty only applies
mid-combat, exactly as natively.

---

## Hooks

Standard Foundry hooks: `Hooks.on("faserip.damageApplied", payload => …)`.

Hooks fire **after the authoritative write has completed**, once on **every
connected client**, whichever client made the change and whether it was local or
relayed through the GM. (Exception: `faserip.preDamage`, which runs only on the
client about to write.) Every payload is plain JSON and includes
`hook`, `timestamp`, and — where applicable — `requestId`, `origin`,
`sourceUuid`, `targetUuid` / `actorUuid`.

`preDamage`, `damageApplied` and the damage-caused `armorChanged` fire for
**all** damage that goes through the native pipeline — including ordinary attacks
made from the character sheet — not just API calls (`requestId` is `null` for
those). `healingApplied` fires for API healing only; healing done natively from
the sheet is still reported through `resourcesUpdated`.

| Hook                        | When / payload highlights                                                                                                                       |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `faserip.ready`             | The API is usable. `{ version, capabilities }`. Fires once per client.                                                                           |
| `faserip.preDamage`         | **Cancellable.** Before damage is written. `{ targetUuid, sourceUuid, route, amount, damageType, damageComponents, bypassArmor, bypassResistance, armorPiercing, before }`. **Return `false` to cancel** (`applyDamage` → `CANCELLED`). Mutate `payload.amount` (integer ≥ 0) to change the damage (single damage type only). |
| `faserip.damageApplied`     | `{ targetUuid, sourceUuid, route, damageType, requestedDamage, healthDamage, armorDamage, lifeLinkRedirected, before, after }` — `before`/`after` are full resource snapshots (`health, healthMax, armor, armorMax, karma, mentalPoints, formId`). |
| `faserip.healingApplied`    | `{ targetUuid, sourceUuid, route, requestedHealing, healed, before, after }`                                                                     |
| `faserip.armorChanged`      | Any armor value change from damage, healing or `modifyArmor`. `{ targetUuid, cause: "damage"｜"healing"｜"modifyArmor", before, after, changes? }` (`before`/`after` are the total armor values) |
| `faserip.featResolved`      | After any FEAT (`rollFEAT`, `rollPower`, `executePower`). `{ actorUuid, kind: "attribute"｜"power", feat, power? }` — `feat` as in `rollFEAT`.  |
| `faserip.comboResolved`     | After `rollCombo`. The whole `rollCombo` result payload (`combo`, `cumulativeDamage`, `damage`, `karma`, `mp`)                                    |
| `faserip.powerResolved`     | After `rollPower`, `executePower`, `rollAttack`. `{ actorUuid, power?, feat?, executed, targetUuids, effects?, damage?, mp }`                      |
| `faserip.statusApplied`     | `applyStatus` **and** `applyRankModifier`. `{ targetUuid, sourceUuid, kind: "status"｜"rankModifier", statusId?, attribute?, chartShift?, effect, refreshed, effectiveRank? }` |
| `faserip.statusRemoved`     | `{ targetUuid, kind: "status"｜"rankModifier", removed: [effect…] }`                                                                             |
| `faserip.formChanged`       | An actor's active form changed (any cause — sheet, macro, API). `{ actorUuid, before: { formId, name }, after: { formId, name }, resources }`    |
| `faserip.resourcesUpdated`  | Health, max Health, armor, karma, Mental Points or form changed on an actor (any cause). `{ actorUuid, before, after, changed: ["health", …] }`   |

Notes: `formChanged` and `resourcesUpdated` are driven by Foundry's own update
hooks (each client fires its own), and are coalesced per actor per tick. They
carry `before` only once the client has seen the actor before (it keeps a
baseline for every world actor and the tokens on the viewed scene). Listener
exceptions are caught and logged; they never undo a completed change.

---

## Authorization

Enforced **on the client that performs the write** — the caller's own client, or
the GM's for relayed requests (the GM re-validates the *sender*, never trusting the
caller's own check).

| Operation                                                              | Allowed for                                                                                   |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| any read (`get*`)                                                      | anyone who can see the actor                                                                  |
| `rollFEAT`, `rollPower`, `rollAttack`, `rollCombo`, `executePower`     | GM, or the owner of `actorUuid` (dice, dialogs and chat belong to the acting user)            |
| `applyDamage`, `applyHealing`, `modifyArmor`, `applyStatus`, `applyRankModifier` | GM; the target's owner; **or any user who names a `sourceUuid` they own**       |
| `removeStatus`, `removeRankModifier`                                   | GM; the target's owner; or the source that applied the effect (matching `sourceUuid`)         |
| `setActionCounters`                                                    | GM or the actor's owner                                                                       |

When the caller can't write the target but is authorized by their source actor,
the request is **relayed to the active GM** (needs socketlib and a connected GM;
otherwise `NO_ACTIVE_GM`). This mirrors native combat, where an attacker's client
asks the GM to apply damage to a defender it doesn't own.

### Relay sender identity (fails closed)

The GM authorizes a relayed request against the sender id that **socketlib reports**
(`this.socketdata.userId`) and nothing else — no user id carried in the request is
ever used. If socketlib does not report a sender, the request is refused with
`NOT_AUTHORIZED` (the GM console logs it once). The GM also refuses a relayed
request when the sender is not a known, currently-connected user, when the sender
is a GM (GMs write directly and never relay, so a forged GM identity gains
nothing), or when the executing client is not a GM.

### What GM-side validation does and does not enforce

Enforced on the GM for every relayed request:

- **Who:** the sender is a connected non-GM user who owns the named `sourceUuid`
  (or owns the target).
- **Targets:** `targetUuid` must resolve to a FASERIP actor; it can be any actor in
  the world (there is no range, scene or visibility check).
- **Shape:** all fields are type-checked; unknown operations are refused.
- **Repeats:** the same `requestId` runs once.

**Not** enforced: that the request corresponds to a real ability use. The attack
roll happens on the player's client, so the GM cannot recompute a damage `amount`
from it, and the relay accepts `amount`, `route`, `bypassArmor`,
`bypassResistance` and `armorPiercing` as supplied. A player who owns a source
actor can therefore ask for arbitrary damage to any actor. The system's native
attack flow has the same property (the attacker's client sends the damage number
to the defender's owner or the GM), so this API is no looser than the sheet, but it
is not stricter either. **Do not rely on the relay to stop a player who is
deliberately sending hand-built requests.** Socket-level sender ids are also
client-supplied in Foundry (the server does not stamp module socket messages), so a
modified client can claim to be another player; the GM-identity and offline-user
checks limit that, but cannot eliminate it.

---

## Errors

`error: { code, message, details }`. Codes:

| Code                     | Meaning                                                                         |
| ------------------------ | ------------------------------------------------------------------------------- |
| `INVALID_REQUEST`        | missing or malformed field (`details.field` names it)                           |
| `NOT_READY`              | the API (or the GM client) has not finished starting                            |
| `ACTOR_NOT_FOUND`        | a UUID did not resolve to a FASERIP actor                                       |
| `TARGET_NOT_FOUND`       | targets have no token on the active scene (native attacks need one)             |
| `NOT_AUTHORIZED`         | the user may not do this to this actor (see [Authorization](#authorization))    |
| `NO_ACTIVE_GM`           | needs the GM relay, but no GM is connected / socketlib missing                  |
| `REQUEST_ID_CONFLICT`    | `requestId` reused with a different payload                                     |
| `CANCELLED`              | cancelled by a `faserip.preDamage` handler                                      |
| `ROLL_CANCELLED`         | the user cancelled a manual-dice entry                                          |
| `POWER_NOT_FOUND`        | no such power (`details.available` lists them)                                  |
| `ITEM_NOT_FOUND`         | no such talent / weapon                                                         |
| `STATUS_NOT_FOUND`       | not a registered status condition                                               |
| `EFFECT_NOT_FOUND`       | no matching effect to remove                                                    |
| `ACTION_BLOCKED`         | a native rule blocks it (stunned, powers negated, not in this form, weapon not equipped…) |
| `ILLEGAL_COMBO`          | the combo is not allowed: too long, or karma spent out of order (`details`)    |
| `INSUFFICIENT_RESOURCES` | not enough Mental Points                                                        |
| `NOT_SUPPORTED`          | not available for this input (e.g. aura power via `executePower`)               |
| `INTERNAL_ERROR`         | unexpected failure; see the console                                             |

`cancelled: true` accompanies `CANCELLED` and `ROLL_CANCELLED`.

---

## Worked example: Mountain-Hammer

The acceptance sequence — Health 100, armor 30:

```js
const api = game.faserip.api;
const base = { sourceUuid: attacker.uuid, targetUuid: defender.uuid, origin: "new-earth-combat" };

// 1. Native yellow FEAT
const feat = await api.rollFEAT({ actorUuid: attacker.uuid, attribute: "strength", difficulty: "yellow" });
if (!feat.success || !feat.feat.passed) return;

// 2. Strip 20 armor            → armor 30 → 10
await api.modifyArmor({ ...base, operation: "strip", amount: 20, requestId: crypto.randomUUID() });

// 3. 40 direct Health damage   → Health 100 → 60, armor untouched
await api.applyDamage({ ...base, amount: 40, route: "health", requestId: crypto.randomUUID() });

// 4. (New Earth resolves knockback and collision)

// 5. 20 physical collision damage → 10 absorbed by armor, 10 Health lost (Health 50)
const hit = await api.applyDamage({ ...base, amount: 20, damageType: "physical", requestId: crypto.randomUUID() });
//   hit.absorbed === 10, hit.healthDamage === 10

// 6. 10 more direct damage     → Health 40; armor stays 10 with degradation disabled
await api.applyDamage({ ...base, amount: 10, route: "health", requestId: crypto.randomUUID() });
```

The numbers in steps 2–6 are checked by `npm run test:api`
([tests/api/core.test.ts](tests/api/core.test.ts)), which drives the same armor and
damage code the API calls (`absorbed 10`, `healthDamage 10`, final Health 40, final
armor 10 with degradation off, and unchanged armor on `route: "health"` even with
degradation on).

---

## Known limitations

- **Unverified in a live Foundry session by the author.** The damage/armor
  arithmetic and the duplicate protection are tested; the Foundry-facing parts
  (socketlib relay, hook broadcast, document writes, `rollAttack` through the
  defense prompt) are not, and should be exercised in your multiplayer QA.
- **Relayed requests fail closed** if socketlib does not report the sender (see
  [Relay sender identity](#relay-sender-identity-fails-closed)). If your socketlib
  build doesn't expose `this.socketdata.userId`, players' cross-ownership
  mutations return `NOT_AUTHORIZED` until it does; GMs and owners acting on their
  own actors are unaffected. Relayed requests are **not** checked against a real
  ability use (damage amount, bypass flags) — see above.
- **`rollAttack` / `executePower` (damage) include the defender's native defense
  prompt**, so they resolve only when the defending player (or GM) answers. Targets
  must have a token on the active scene. The attack's outcome is reported from the
  `faserip.damageApplied` events it produced, not from the attack roll itself.
- **Combos** (`rollCombo`) take one attack source per combo: no multi-weapon /
  multi-arm sets, no remote-placed or mass-effect powers, no auras. Combos of
  healing or effect powers are not combos in the native rules either; use `executePower`.
- **Combo status is only what the native flow reports.** Each attack's roll total is
  returned, not its FEAT color or the defender's individual response; the defenders'
  results are in `damage`.
- **Where the sheet's own combo behavior is inconsistent, the API picks one** and says
  so here: exhaustion applies to power combos too (the sheet only applies it to weapon
  combos and single attacks), and only once an attack was actually rolled (the sheet
  applies it even to a combo cancelled before its first roll).
- **`applyHealing` heals the current form only.** There is no "heal inactive form".
- **Armor values**: `before/after.armor` is the native armor bar (the flat/physical
  value). Per-type armor (magic, mental, fire, …) is in `getDefenses` and
  `modifyArmor.soak`. Body Armor soak is not suppressed by a power-negation
  region in the damage pipeline (this matches the system's existing damage code).
- **Direct Health damage still honors resistance powers** unless `bypassResistance`.
- **`executePower`** does not support auras, Blend In, mass-effect or remote-placed
  powers.
- **Idempotency memory** is per-client and lives for 10 minutes; it does not survive a
  reload.
- **Hooks and `resourcesUpdated`/`formChanged` baselines** are per client; the first
  change to an actor a client has never seen may arrive without `before`.

**Use instead:** to read raw documents, prefer the `get*` functions; to wait for
combat events, use the hooks rather than polling actors.

---

## Versioning and compatibility

- The API version is separate from the system version. It stays at `1.0.0` until a
  first release. After that it changes only when an already-released version is
  broken in a way that cannot be done backward-compatibly. **Additions and fixes
  never change it** (new functions, new optional fields, new hooks and new error
  codes all arrive under the same version).
- Existing functions keep their request fields and result fields; new fields may
  appear in results, so ignore fields you don't know. `error.code` values you
  handle will keep their meaning.
- Because additions don't change the version, **`capabilities()` is the feature
  check** (it lists the functions, hooks and error codes this build has).
  `api.supports(...)` only tells you the contract is compatible.
- Compatible with Foundry v13 and v14. Tested against the system's own typecheck and
  build; see "Known limitations" for what has not been run live.

| API   | System build                    | Notes                                  |
| ----- | ------------------------------- | -------------------------------------- |
| 1.0.0 | first build after FASERIP 1.7.17 | unreleased; in development (this doc) |
