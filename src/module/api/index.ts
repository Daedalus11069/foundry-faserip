/**
 * FASERIP integration API - `game.faserip.api`.
 *
 * A stable, versioned, asynchronous surface for other Foundry modules. Every
 * function takes one request object and returns a Promise of a structured
 * result; none of them throw. See API.md at the repository root for the full
 * reference.
 *
 *   const result = await game.faserip.api.applyDamage({ ... });
 *   if (!result.success) console.warn(result.error.code, result.error.message);
 */

import { API_ERROR_CODES, ApiError } from "./errors";
import { resolveActor } from "./access";
import { API_HOOKS, isRelayAvailable } from "./hooks";
import { installRemoteExecutor, invokeMutation, failure } from "./dispatcher";
import { runOnce } from "./idempotency";
import { registerWatchers } from "./watchers";
import { requireObject, optEnum, optString } from "./validate";
import {
  getActionCounters,
  getDefenses,
  getEffectiveRanks,
  getPowersList,
  getResources,
  getTalentsList,
  snapshotResources
} from "./state";
import { listStatuses } from "./effects";
import { executePower, rollAttack, rollFeat, rollPower } from "./rolls";
import { cancelCombo, getAttackOptions, previewCombo, rollCombo } from "./combo";
import { DamageType } from "../enums";
import { ATTRIBUTE_KEYS } from "../utils/stat-debuffs";
import { isActorDead, isActorUnconscious } from "../utils/damage-application";

/** Semantic version of the API contract (independent of the system version). */
/**
 * Stays 1.0.0 until a first release. After that it changes only when a released
 * version is broken in a way that cannot be done backward-compatibly; additions
 * and fixes never change it. Use capabilities() to detect what a build offers.
 */
export const API_VERSION = "1.0.0";

const [MAJOR, MINOR, PATCH] = API_VERSION.split(".").map(Number);

let ready = false;

type Request = Record<string, any>;

/** Accept a bare UUID string as shorthand for `{ actorUuid }`. */
function asRequest(arg: unknown): Request {
  return typeof arg === "string" ? { actorUuid: arg } : requireObject(arg);
}

/** Wrap a read-only function: structured failures instead of throws. */
function read<T extends object>(
  fn: (req: Request) => Promise<T> | T
): (arg: unknown) => Promise<T | ReturnType<typeof failure>> {
  return async arg => {
    try {
      return await fn(asRequest(arg));
    } catch (err) {
      return failure(err, arg);
    }
  };
}

/** Wrap a roll: structured failures, and at-most-once per requestId. */
function roll(
  operation: string,
  fn: (req: Request) => Promise<any>
): (arg: unknown) => Promise<any> {
  return async arg => {
    try {
      const req = requireObject(arg);
      return await runOnce(operation, req, () => fn(req));
    } catch (err) {
      return failure(err, arg);
    }
  };
}

const mutate = (operation: string) => (req: unknown) =>
  invokeMutation(operation, req);

const FUNCTIONS: Record<string, { tier: 1 | 2; mutates: boolean; runsOn: string }> = {
  rollFEAT: { tier: 1, mutates: true, runsOn: "caller (must own the actor)" },
  rollPower: { tier: 1, mutates: true, runsOn: "caller (must own the actor)" },
  rollAttack: { tier: 1, mutates: true, runsOn: "caller (must own the actor)" },
  getAttackOptions: { tier: 2, mutates: false, runsOn: "caller" },
  previewCombo: { tier: 2, mutates: false, runsOn: "caller" },
  rollCombo: { tier: 2, mutates: true, runsOn: "caller (must own the actor)" },
  cancelCombo: { tier: 2, mutates: false, runsOn: "client that started the combo" },
  applyDamage: { tier: 1, mutates: true, runsOn: "caller, or GM relay" },
  applyHealing: { tier: 1, mutates: true, runsOn: "caller, or GM relay" },
  modifyArmor: { tier: 1, mutates: true, runsOn: "caller, or GM relay" },
  getResources: { tier: 1, mutates: false, runsOn: "caller" },
  getDefenses: { tier: 1, mutates: false, runsOn: "caller" },
  getActorState: { tier: 1, mutates: false, runsOn: "caller" },
  getPowers: { tier: 2, mutates: false, runsOn: "caller" },
  getTalents: { tier: 2, mutates: false, runsOn: "caller" },
  executePower: { tier: 2, mutates: true, runsOn: "caller (must own the actor)" },
  applyStatus: { tier: 2, mutates: true, runsOn: "caller, or GM relay" },
  removeStatus: { tier: 2, mutates: true, runsOn: "caller, or GM relay" },
  getStatuses: { tier: 2, mutates: false, runsOn: "caller" },
  applyRankModifier: { tier: 2, mutates: true, runsOn: "caller, or GM relay" },
  removeRankModifier: { tier: 2, mutates: true, runsOn: "caller, or GM relay" },
  getEffectiveRank: { tier: 2, mutates: false, runsOn: "caller" },
  getActionCounters: { tier: 2, mutates: false, runsOn: "caller" },
  setActionCounters: { tier: 2, mutates: true, runsOn: "caller (must own the actor)" }
};

function createApi() {
  const api = {
    /** Semantic version of this API. Breaking changes bump the major. */
    version: API_VERSION,
    versionInfo: Object.freeze({ major: MAJOR, minor: MINOR, patch: PATCH }),

    /** Whether the system has finished starting up and the API may be used. */
    isReady(): boolean {
      return ready;
    },

    /**
     * True if this API is at least `minVersion` and has the same major
     * version - i.e. everything `minVersion` promised is still here.
     */
    supports(minVersion: string): boolean {
      const [major, minor = 0, patch = 0] = String(minVersion)
        .split(".")
        .map(n => Number(n));
      if (![major, minor, patch].every(Number.isFinite)) return false;
      if (major !== MAJOR) return false;
      if (minor !== MINOR) return minor < MINOR;
      return patch <= PATCH;
    },

    /** What this build offers: functions, hooks, enums and the environment. */
    capabilities() {
      return {
        api: { name: "faserip.api", version: API_VERSION },
        ready,
        system: {
          id: "faserip",
          // @ts-expect-error - Foundry game globals
          version: game.system?.version ?? null
        },
        // @ts-expect-error - Foundry game globals
        foundry: game.version ?? null,
        functions: FUNCTIONS,
        hooks: [...API_HOOKS],
        enums: {
          attributes: [...ATTRIBUTE_KEYS],
          damageTypes: Object.values(DamageType).filter(
            t => t !== DamageType.None
          ),
          damageRoutes: ["normal", "health", "armor"],
          armorOperations: ["reduce", "strip", "increase"],
          difficulties: ["green", "yellow", "red"],
          statuses: (CONFIG.statusEffects as any[]).map(s => s.id),
          errorCodes: Object.values(API_ERROR_CODES)
        },
        features: {
          idempotentRequests: true,
          gmRelay: isRelayAvailable(),
          socketlib:
            // @ts-expect-error - Foundry game globals
            !!game.modules?.get("socketlib")?.active
        },
        settings: {
          degradingArmor:
            (game.settings.get("faserip", "degradingArmor") as string) ??
            "none",
          mentalPoints: !!game.settings.get("faserip", "mpEnabled")
        }
      };
    },

    /* — Priority one: combat — */
    rollFEAT: roll("rollFEAT", rollFeat),
    rollPower: roll("rollPower", rollPower),
    rollAttack: roll("rollAttack", rollAttack),

    /* — Native combos — */
    getAttackOptions: read(getAttackOptions),
    previewCombo: read(previewCombo),
    rollCombo: roll("rollCombo", rollCombo),
    cancelCombo: read(cancelCombo),
    applyDamage: mutate("applyDamage"),
    applyHealing: mutate("applyHealing"),
    modifyArmor: mutate("modifyArmor"),
    getResources: read(async req => ({
      success: true,
      applied: false,
      error: null,
      ...getResources(await resolveActor(req.actorUuid, "actorUuid"))
    })),
    getDefenses: read(async req => ({
      success: true,
      applied: false,
      error: null,
      ...getDefenses(
        await resolveActor(req.actorUuid, "actorUuid"),
        optString(req, "damageType")
      )
    })),
    getActorState: read(async req => {
      const actor = await resolveActor(req.actorUuid, "actorUuid");
      const system = actor.system as any;
      return {
        success: true,
        applied: false,
        error: null,
        actorUuid: actor.uuid,
        name: actor.name,
        type: actor.type,
        alias: system.alias || null,
        isToken: !!(actor as any).isToken,
        forms: (system.forms ?? []).map((f: any) => ({
          id: f.id,
          name: f.name,
          isPrimary: !!f.isPrimary,
          current: f.id === system.currentFormId
        })),
        resources: getResources(actor),
        defenses: getDefenses(actor),
        ranks: getEffectiveRanks(actor),
        powers: getPowersList(actor),
        talents: getTalentsList(actor),
        statuses: listStatuses(actor),
        counters: getActionCounters(actor),
        flags: {
          unconscious: isActorUnconscious(actor),
          dead: isActorDead(actor)
        }
      };
    }),

    /* — Priority two: effects and abilities — */
    getPowers: read(async req => {
      const actor = await resolveActor(req.actorUuid, "actorUuid");
      const all = req.includeInactive === true;
      return {
        success: true,
        applied: false,
        error: null,
        actorUuid: actor.uuid,
        powers: getPowersList(actor).filter(
          p => all || p.activeInCurrentForm
        )
      };
    }),
    getTalents: read(async req => {
      const actor = await resolveActor(req.actorUuid, "actorUuid");
      return {
        success: true,
        applied: false,
        error: null,
        actorUuid: actor.uuid,
        talents: getTalentsList(actor)
      };
    }),
    executePower: roll("executePower", executePower),
    applyStatus: mutate("applyStatus"),
    removeStatus: mutate("removeStatus"),
    getStatuses: read(async req => {
      const actor = await resolveActor(req.actorUuid, "actorUuid");
      return {
        success: true,
        applied: false,
        error: null,
        actorUuid: actor.uuid,
        statuses: listStatuses(actor, {
          kind: optString(req, "kind"),
          statusId: optString(req, "statusId"),
          sourceId: optString(req, "sourceId"),
          attribute: optString(req, "attribute")
        })
      };
    }),
    applyRankModifier: mutate("applyRankModifier"),
    removeRankModifier: mutate("removeRankModifier"),
    getEffectiveRank: read(async req => {
      const actor = await resolveActor(req.actorUuid, "actorUuid");
      const attribute = optEnum(req, "attribute", ATTRIBUTE_KEYS);
      return {
        success: true,
        applied: false,
        error: null,
        actorUuid: actor.uuid,
        ranks: getEffectiveRanks(actor, attribute)
      };
    }),
    getActionCounters: read(async req => ({
      success: true,
      applied: false,
      error: null,
      ...getActionCounters(await resolveActor(req.actorUuid, "actorUuid"))
    })),
    setActionCounters: mutate("setActionCounters")
  };
  return Object.freeze(api);
}

export type FaseripApi = ReturnType<typeof createApi>;

/** The API object, created once so `game.faserip.api` is stable across the session. */
export const faseripApi: FaseripApi = createApi();

/**
 * Finish startup: wire the GM relay, start the change watchers, and announce
 * `faserip.ready`. Call once, after the system's own ready work is done.
 */
export function startApi(): void {
  if (ready) return;
  installRemoteExecutor();
  registerWatchers();
  ready = true;
  (Hooks as any).callAll("faserip.ready", {
    hook: "faserip.ready",
    version: API_VERSION,
    capabilities: faseripApi.capabilities()
  });
}

export { ApiError, snapshotResources };
