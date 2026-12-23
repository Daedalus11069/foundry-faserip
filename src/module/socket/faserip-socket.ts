/**
 * FASERIP Socket System
 * Handles multiplayer combat interactions - defense prompts, damage application, etc.
 */

import type { FaseripActor } from "../documents";
import DefenseResponseModal from "../applications/DefenseResponseModal.vue";
import CounterAttackModal from "../applications/CounterAttackModal.vue";
import { VueDialog } from "../applications/vue-dialog";
import { formatRankDisplay, RollResult } from "../enums";
import type { BaseActorSystemData } from "../types/actor-system";
import {
  snapshotResources
} from "../api/state";
import { callPreHook, emitApiHook, attachApiSocket } from "../api/hooks";
import {
  applyDamageToActor,
  type DamageApplicationResult,
  isActorDead,
  isActorUnconscious,
  isPhysicalDefenseAttribute,
  type DamageComponent
} from "../utils/damage-application";
import { getActiveLifeLinkRedirect } from "../utils/power-aura";
import {
  createEffectRegion,
  type CreateEffectRegionOptions
} from "../utils/region-effects";
import type { ArmorPiercingResult } from "../utils/armor-piercing";
import { getEffectiveAttributeData } from "../utils/stat-debuffs";
import { cannotPhysicallyDefend } from "../utils/status-mechanics";
import { applyTemporaryModifier } from "../utils/temp-effects";
import { PvpDefenderView } from "../applications/pvp-defender-view";
import {
  dispatchPvpAction,
  getPvpApp,
  type PvpSnapshot,
  type PvpDefenderAction,
  type FaseripPvpConfig
} from "../integrations/holosuite-pvp-intrusion";
import { FaseripRoll } from "../rolling/FaseripRoll";

/**
 * Socket module instance
 */
let socket: any = null;

interface ApplyStatDebuffData {
  targetActorId: string;
  targetTokenId?: string;
  attribute: string;
  chartShift: number;
  roundsRemaining: number;
  sourcePowerId?: string;
  sourcePowerName?: string;
  durationFormula?: string;
  combatId?: string | null;
}

interface ApplyDamageBuffData {
  targetActorId: string;
  targetTokenId?: string;
  chartShift: number;
  roundsRemaining: number;
  sourcePowerId?: string;
  sourcePowerName?: string;
  sourceWeaponId?: string;
  sourceWeaponName?: string;
  durationFormula?: string;
  combatId?: string | null;
}

interface ApplyStatusEffectData {
  targetActorId: string;
  targetTokenId?: string;
  statusId: string;
  roundsRemaining: number;
  indefinite?: boolean;
  sourcePowerId?: string;
  sourcePowerName?: string;
  sourceWeaponId?: string;
  sourceWeaponName?: string;
  durationFormula?: string;
  combatId?: string | null;
}

interface ApplyDotData {
  targetActorId: string;
  targetTokenId?: string;
  dotRank: string;
  /** Fixed per-tick damage, when the triggering roll's actual damage should be used instead of RANK_VALUES[dotRank]. */
  dotDamage?: number;
  armorPiercing?: string | null;
  roundsRemaining: number;
  indefinite?: boolean;
  casterActorId?: string | null;
  sourcePowerId?: string;
  sourcePowerName?: string;
  sourceWeaponId?: string;
  sourceWeaponName?: string;
  durationFormula?: string;
  combatId?: string | null;
}

/**
 * Data structure for defense prompt sent to defender
 */
interface DefensePromptData {
  targetActorId: string;
  targetTokenId?: string; // For unlinked tokens
  attackerName: string;
  attackRoll: number; // The attacker's roll result
  attackType: "melee" | "ranged" | "thrown" | "psyche" | "strength"; // Determines which attribute defender uses
  attackAttribute: string; // Name of attacking attribute (Fighting, Agility, Psyche)
  attackResult?: string; // FASERIP result (Red, Yellow, Green, White, etc.)
  attackRank?: string; // Attacker's rank
  powerName?: string; // If attacking with a power
  promptId?: string; // Unique ID for tracking race conditions in multi-GM scenarios
  comboIndex?: number; // Current attack number in combo (1-based)
  comboTotal?: number; // Total number of attacks in combo
}

/**
 * Response from defender after choosing defense
 */
interface DefenseResponse {
  defenseType: "defend" | "takeHit";
  defenseRoll?: number;
  defenseAttribute?: string; // Which attribute they defended with
  defended?: boolean;
  _rollJSON?: any; // Serialized roll data
  _defenseSuccess?: boolean;
  _resultText?: string; // Result text (e.g., "Success", "Critical")
  _resultClass?: string; // CSS class for result (e.g., "green", "red")
  _targetActorId?: string;
  _respondingUserId?: string;
  _isUltimateBotch?: boolean; // True if defense roll was 1 (catastrophic failure)
  _isBotch?: boolean; // True if defense roll was 2-5 (regular botch)
}

/**
 * Map to track active defense prompts (for cancellation in multi-GM scenarios)
 */
const activeDefensePrompts = new Map<
  string,
  { dialog: any; resolve: (value: DefenseResponse | null) => void }
>();

/**
 * Persisted (Actor flag) record of a defense prompt that has been shown to
 * the defender but not yet resolved. Written right before the dialog is
 * rendered and cleared once it resolves, so a refreshed/relogged-in
 * defender client can detect it on the `ready` hook and re-show the same
 * dialog instead of the prompt silently vanishing.
 */
interface PendingAttackFlag extends DefensePromptData {
  promptId: string;
  createdAt: number;
}

/** How long a pending-attack flag can sit unresolved before we give up on
 * it automatically resolving as a take-hit rather than blocking forever. */
const PENDING_ATTACK_STALE_MS = 24 * 60 * 60 * 1000;

/**
 * Persisted (Actor flag) record of the outcome of a defense prompt, written
 * whenever a prompt resolves (live or recovered-after-refresh). This lets
 * the attacker's client - whose original socketlib RPC call died if the
 * defender's browser refreshed mid-prompt - recover the answer by polling
 * the actor's flags instead of only awaiting the (now-dead) direct response.
 */
interface DefenseResolutionFlag {
  promptId: string;
  response: DefenseResponse;
}

/**
 * Data structure for counter-attack prompt sent to defender
 */
interface CounterAttackPromptData {
  defenderActorId: string;
  defenderTokenId?: string;
  defenderName: string;
  attackerName: string;
  defenseRoll: number;
  attackRoll: number;
  // The actual color result each roll landed on, from that roller's own
  // rank chart - NOT derivable from the raw roll numbers, since the two
  // rolls are checked against different (and differently-ranked) charts.
  defenseResultColor: "white" | "green" | "yellow" | "red";
  attackResultColor: "white" | "green" | "yellow" | "red";
  counterType: "ultimate-vs-ultimate" | "ultimate-vs-normal" | "red-vs-normal";
  promptId?: string;
}

/**
 * Response from defender after choosing whether to counter
 */
interface CounterAttackResponse {
  counterAttack: boolean;
  _respondingUserId?: string;
}

/**
 * Map to track active counter-attack prompts
 */
const activeCounterPrompts = new Map<
  string,
  { dialog: any; resolve: (value: CounterAttackResponse | null) => void }
>();

/**
 * Initialize the socket system
 */
export function initializeSocket(): void {
  // @ts-expect-error - Foundry game global
  if (!game.ready) {
    console.warn("FASERIP Socket | Game not ready, deferring initialization");
    Hooks.once("ready", initializeSocket);
    return;
  }

  // @ts-expect-error - Foundry game.modules global
  if (!game.modules.get("socketlib")?.active) {
    console.warn(
      "FASERIP Socket | socketlib module is not active. Defense prompts may not work correctly in multiplayer."
    );
    return;
  }

  // @ts-expect-error - socketlib is a Foundry module
  socket = window.socketlib.registerSystem("faserip");
  // Integration API: GM relay for mutations + cross-client hook broadcast
  attachApiSocket(socket);

  // Register handler functions that can be called remotely
  socket.register("promptDefense", handleDefensePrompt);
  socket.register("cancelDefensePrompt", handleCancelDefensePrompt);
  socket.register("promptCounterAttack", handleCounterAttackPrompt);
  socket.register("cancelCounterAttackPrompt", handleCancelCounterAttackPrompt);
  socket.register("promptResist", handleResistPrompt);
  socket.register("applyDamage", handleApplyDamage);
  socket.register("applyLifeLinkRedirect", handleApplyLifeLinkRedirect);
  socket.register("applyStatDebuff", handleApplyStatDebuff);
  socket.register("applyDamageBuff", handleApplyDamageBuff);
  socket.register("applyStatusEffect", handleApplyStatusEffect);
  socket.register("applyDot", handleApplyDot);
  socket.register("removeDot", handleRemoveDot);
  socket.register("setDoorLockState", handleSetDoorLockState);
  socket.register("setDoorHackRequiredColor", handleSetDoorHackRequiredColor);
  socket.register("setDoorHackGraphName", handleSetDoorHackGraphName);
  socket.register("closeHackSpectator", handleCloseHackSpectator);
  socket.register("promptManagedHackMode", handlePromptManagedHackMode);
  socket.register("promptNodeHackMode", handlePromptNodeHackMode);
  socket.register("openPvpDefenderView", handleOpenPvpDefenderView);
  socket.register("pvpStateUpdate", handlePvpStateUpdate);
  socket.register("pvpDefenderAction", handlePvpDefenderAction);
  socket.register("setBlendInState", handleSetBlendInState);
  socket.register("revealBlendedToken", handleRevealBlendedToken);
  socket.register("createEffectRegion", handleCreateEffectRegion);
  socket.register("deleteEffectRegion", handleDeleteEffectRegion);
  socket.register("applyHealing", handleApplyHealing);
}

/**
 * Healing a targeted actor writes to that actor (or, for unlinked tokens, to
 * its token delta). Players normally can't do either for actors they don't
 * own, so the write is relayed to the active GM (see requestHealingApplication).
 */
export type ApplyHealingData = {
  targetActorId: string;
  targetTokenId?: string | null;
} & (
  | { kind: "health"; value: number }
  | { kind: "armor"; armorIndex: number; value: number }
  | { kind: "armorPower"; powerIndex: number; value: number }
);

async function handleApplyHealing(data: ApplyHealingData): Promise<boolean> {
  let token: any;
  let targetActor: any;
  if (data.targetTokenId) {
    token = canvas?.tokens?.placeables.find(
      (t: Token) => t.id === data.targetTokenId
    );
    targetActor = token?.actor;
  }
  if (!targetActor) {
    // @ts-expect-error - Foundry game.actors collection
    targetActor = game.actors?.get(data.targetActorId);
  }
  if (!targetActor) {
    console.error("FASERIP Socket | Target actor not found for healing");
    return false;
  }

  if (data.kind === "health") {
    if (token && !token.document.actorLink) {
      await token.document.update({
        "delta.system.resources.health.value": data.value
      });
    } else {
      await targetActor.update({
        "system.resources.health.value": data.value
      });
    }
  } else if (data.kind === "armor") {
    const newArmors = foundry.utils.deepClone(
      targetActor.system.armors
    ) as any[];
    if (!newArmors[data.armorIndex]) return false;
    newArmors[data.armorIndex].value = data.value;
    await targetActor.update({ "system.armors": newArmors });
  } else {
    const newPowers = foundry.utils.deepClone(
      targetActor.system.powers
    ) as any[];
    if (!newPowers[data.powerIndex]) return false;
    newPowers[data.powerIndex].value = data.value;
    await targetActor.update({ "system.powers": newPowers });
  }
  return true;
}

export async function requestHealingApplication(
  data: ApplyHealingData
): Promise<boolean> {
  // @ts-expect-error - Foundry game.user global
  if (game.user?.isGM || !socket) {
    return await handleApplyHealing(data);
  }

  // @ts-expect-error - Foundry game.users global
  const gm = game.users?.activeGM;
  if (!gm) {
    ui.notifications?.error("A GM must be connected to apply healing.");
    return false;
  }
  return !!(await socket.executeAsUser("applyHealing", gm.id, data));
}

// Re-show any defense prompts left unresolved on actors this user owns from
// before a refresh/relogin. Registered as its own `ready` hook (separate
// from initializeSocket's) so it runs once actors/canvas are available
// regardless of socketlib's own readiness gating above.
Hooks.once("ready", () => {
  checkPendingAttacksOnReady();
});

/**
 * GM-side: create a Region embedded document (a power aura or a weapon's
 * on-hit area-of-effect blast). Creating an embedded Region requires Scene
 * Update permission, which players don't have by default - route through
 * here (relayed via socketlib when the caller isn't the GM) instead of
 * calling createEffectRegion directly from player-triggered code, or the
 * creation silently fails with a permission error.
 */
interface CreateEffectRegionRequestData {
  sceneUuid: string;
  name: string;
  color?: string;
  visibility?: number;
  follow?: boolean;
  tokenUuid?: string;
  origin?: { x: number; y: number };
  shape: CreateEffectRegionOptions["shape"];
  behaviors: any[];
}

async function handleCreateEffectRegion(
  data: CreateEffectRegionRequestData
): Promise<{ regionId: string; regionUuid: string } | null> {
  // @ts-expect-error - Foundry fromUuidSync global
  const scene = fromUuidSync(data.sceneUuid);
  if (!scene) {
    console.error(
      "FASERIP Socket | Scene not found for effect region creation"
    );
    return null;
  }

  // @ts-expect-error - Foundry fromUuidSync global
  const token = data.tokenUuid ? fromUuidSync(data.tokenUuid) : undefined;

  const region = await createEffectRegion({
    scene,
    name: data.name,
    color: data.color,
    visibility: data.visibility,
    follow: data.follow,
    token,
    origin: data.origin,
    shape: data.shape,
    behaviors: data.behaviors
  });

  return region ? { regionId: region.id, regionUuid: region.uuid } : null;
}

export async function requestCreateEffectRegion(
  data: CreateEffectRegionRequestData
): Promise<{ regionId: string; regionUuid: string } | null> {
  // @ts-expect-error - Foundry game.user global
  if (game.user?.isGM) {
    return await handleCreateEffectRegion(data);
  }
  if (!socket) {
    ui.notifications?.warn(
      "socketlib is required for a player to place this power's region (e.g. an aura or blast area) - ask the GM to activate it, or enable socketlib."
    );
    return null;
  }
  return await socket.executeAsGM("createEffectRegion", data);
}

/**
 * GM-side: delete a Region embedded document - same permission story as
 * creation above, so it gets the same GM-relay treatment.
 */
interface DeleteEffectRegionRequestData {
  regionUuid: string;
}

async function handleDeleteEffectRegion(
  data: DeleteEffectRegionRequestData
): Promise<boolean> {
  // @ts-expect-error - Foundry fromUuidSync global
  const region = fromUuidSync(data.regionUuid);
  if (!region) return false;
  await region.parent?.deleteEmbeddedDocuments("Region", [region.id]);
  return true;
}

export async function requestDeleteEffectRegion(
  regionUuid: string
): Promise<boolean> {
  // @ts-expect-error - Foundry game.user global
  if (game.user?.isGM) {
    return await handleDeleteEffectRegion({ regionUuid });
  }
  if (!socket) {
    console.warn(
      "FASERIP Socket | Socket not initialized - cannot delete effect region remotely"
    );
    return false;
  }
  return await socket.executeAsGM("deleteEffectRegion", { regionUuid });
}

/**
 * GM-side: set or clear a token's blendIn flag. Any client can request this
 * (e.g. activating a stealth power) since token flag updates require GM or
 * owner permission and the requester may not own the token document.
 */
async function handleSetBlendInState(data: {
  tokenUuid: string;
  flag: import("../utils/blend-in").BlendInFlag | null;
}): Promise<void> {
  // Typed as any: Foundry's flag typing rejects our custom "faserip" scope
  const tokenDoc = fromUuidSync(data.tokenUuid as any) as any;
  if (!tokenDoc) {
    console.error(
      "FASERIP Socket | Blend-in target token not found",
      data.tokenUuid
    );
    return;
  }

  if (data.flag) {
    await tokenDoc.setFlag("faserip", "blendIn", data.flag);
  } else {
    await tokenDoc.unsetFlag("faserip", "blendIn");
  }
}

export async function requestBlendInStateChange(
  tokenDoc: TokenDocument,
  flag: import("../utils/blend-in").BlendInFlag | null
): Promise<void> {
  const data = { tokenUuid: tokenDoc.uuid, flag };
  if (!socket) {
    await handleSetBlendInState(data);
    return;
  }
  await socket.executeAsGM("setBlendInState", data);
}

/**
 * GM-side: append a spotting user to a token's blendIn.spottedBy list.
 * Runs as GM so it works regardless of who owns the blending token.
 */
async function handleRevealBlendedToken(data: {
  tokenUuid: string;
  userId: string;
}): Promise<void> {
  // Typed as any: Foundry's flag typing rejects our custom "faserip" scope
  const tokenDoc = fromUuidSync(data.tokenUuid as any) as any;
  if (!tokenDoc) {
    console.error(
      "FASERIP Socket | Blend-in reveal target not found",
      data.tokenUuid
    );
    return;
  }

  const flag = tokenDoc.getFlag("faserip", "blendIn");
  if (!flag?.active || flag.spottedBy.includes(data.userId)) return;

  await tokenDoc.setFlag("faserip", "blendIn", {
    ...flag,
    spottedBy: [...flag.spottedBy, data.userId]
  });
}

export async function requestBlendInReveal(
  tokenDoc: TokenDocument,
  userId: string
): Promise<void> {
  const data = { tokenUuid: tokenDoc.uuid, userId };
  if (!socket) {
    await handleRevealBlendedToken(data);
    return;
  }
  await socket.executeAsGM("revealBlendedToken", data);
}

/** Open PvP defender views on THIS client, keyed by session id - at most
 * one per active managed intrusion this client is defending. */
const pvpDefenderViews = new Map<string, PvpDefenderView>();

/**
 * Opens the defender's cross-client view (see PvpDefenderView) on the
 * defending player's own client, the moment a managed PvP intrusion starts.
 * Runs on the defender's client via socketlib - the attacker's client never
 * touches this view directly, only ever sends it fresh snapshots.
 */
function handleOpenPvpDefenderView(data: {
  pvp: FaseripPvpConfig;
  snapshot: PvpSnapshot;
}): void {
  const existing = pvpDefenderViews.get(data.snapshot.sessionId);
  if (existing) {
    existing.applySnapshot(data.snapshot);
    existing.render(true);
    return;
  }

  const view = new PvpDefenderView(
    data.snapshot,
    (action: PvpDefenderAction) => {
      if (!socket) return;
      socket.executeAsUser("pvpDefenderAction", data.pvp.attackerUserId, {
        sessionId: data.snapshot.sessionId,
        action
      });
    }
  );
  pvpDefenderViews.set(data.snapshot.sessionId, view);
  void view.render(true);
}

/**
 * Pushes a fresh snapshot into an already-open defender view (or opens one,
 * defensively, if this client somehow missed the original open message -
 * e.g. it connected after the hack started). Also closes the view a few
 * seconds after the run ends, once the player has had a chance to read the
 * result.
 */
function handlePvpStateUpdate(snapshot: PvpSnapshot): void {
  const view = pvpDefenderViews.get(snapshot.sessionId);
  if (!view) return; // No open() message ever arrived for this session on this client - nothing to update.
  view.applySnapshot(snapshot);
  if (snapshot.ended) {
    globalThis.setTimeout(() => {
      view.close?.();
      pvpDefenderViews.delete(snapshot.sessionId);
    }, 6000);
  }
}

/**
 * Runs on the ATTACKER's client (the one actually holding the live,
 * authoritative Node Intrusion app instance) - applies a defender action
 * requested remotely from their own view, via the same move/recapture/scan
 * logic used when a GM plays both sides from one instance (see
 * holosuite-node-intrusion-patch.ts's registerPvpActionHandler call). The
 * resulting fresh snapshot is broadcast back so the defender's view reflects
 * the outcome (a failed recapture, an updated turn, etc).
 */
async function handlePvpDefenderAction(data: {
  sessionId: string;
  action: PvpDefenderAction;
}): Promise<void> {
  // Resolve the pvp config from the live app itself (registered under this
  // same session id) rather than trusting anything the remote client sent,
  // since dispatchPvpAction only hands back a plain snapshot.
  const app = getPvpApp(data.sessionId);
  const pvp: FaseripPvpConfig | undefined = app?.__faseripHackContext?.pvp;
  const snapshot = await dispatchPvpAction(data.sessionId, data.action);
  if (!snapshot || !pvp) return;
  broadcastPvpState(pvp, snapshot);
}

/**
 * Opens the defender's cross-client view for the first time, right after a
 * managed PvP intrusion's node graph is generated. No-op if there's no
 * connected defender user distinct from the attacker (the GM-plays-both-
 * sides case keeps using the single attacker-side instance, as before).
 */
export function openPvpDefenderView(
  pvp: FaseripPvpConfig,
  snapshot: PvpSnapshot
): void {
  if (!pvp.defenderUserId || pvp.defenderUserId === pvp.attackerUserId) return;
  if (!socket) {
    // requestManagedHackMode should already have refused to force managed
    // mode without a working transport - reaching here with a distinct
    // defenderUserId anyway means something upstream changed, so surface it
    // loudly instead of silently leaving the defender with no window at all
    // (again).
    console.warn(
      "faserip | Cannot open the PvP defender view - socketlib is not active."
    );
    return;
  }
  socket.executeAsUser("openPvpDefenderView", pvp.defenderUserId, {
    pvp,
    snapshot
  });
}

/** Pushes a fresh PvpSnapshot to the defender's cross-client view, if one is
 * open for this session (no-op otherwise, e.g. GM-plays-both-sides mode). */
export function broadcastPvpState(
  pvp: { defenderUserId: string | null },
  snapshot: PvpSnapshot
): void {
  if (!socket || !pvp.defenderUserId) return;
  socket.executeAsUser("pvpStateUpdate", pvp.defenderUserId, snapshot);
}

interface ManagedHackModePromptData {
  targetActorId: string;
  targetTokenId?: string;
  attackerName: string;
  /** True when the target is player-owned - managed mode is mandatory then,
   * so the prompt is informational only (no Yes/No choice). */
  forced: boolean;
}

interface ManagedHackModeResponse {
  managed: boolean;
}

/**
 * Shown on the defending actor's owner's client (GM for an NPC, the
 * controlling player for a PC) whenever a single-target HoloSuite hack is
 * about to start, to decide whether this runs as a PvP "managed" intrusion
 * (see holosuite-pvp-intrusion.ts - the defender actively moves/recaptures
 * nodes on their own combat turns) or the classic point/time trace. Forced
 * to managed with no choice when the target is player-owned, per design -
 * a PC is always an active defender, never a passive clock.
 */
async function handlePromptManagedHackMode(
  data: ManagedHackModePromptData
): Promise<ManagedHackModeResponse> {
  if (data.forced) return { managed: true };

  // @ts-expect-error - Foundry DialogV2 is not typed in the current version
  const managed = await globalThis.foundry.applications.api.DialogV2.confirm({
    window: { title: "Incoming Intrusion" },
    content: `<p><strong>${data.attackerName}</strong> is attempting to hack a system you control. Run this as a managed defense (you actively move/recapture nodes on your own combat turns) instead of the passive trace clock?</p>`,
    rejectClose: false,
    modal: true
  });
  return { managed: !!managed };
}

/**
 * Requests the managed-vs-classic hack mode choice from the target's owner.
 * Mirrors requestDefenseResponse's owner-resolution (findTokenControllers)
 * but only ever asks the first controller - unlike a defense roll, this
 * isn't racing simultaneous responses, just picking who gets asked.
 */
export async function requestManagedHackMode(
  targetActor: FaseripActor,
  data: Omit<ManagedHackModePromptData, "forced">
): Promise<boolean> {
  // A player-owned actor always defends actively - no prompt, no opt-out.
  const forced = !targetActor.hasPlayerOwner;

  if (!socket) {
    // @ts-expect-error - Foundry game.user global
    if (game.user?.isGM || targetActor.isOwner) {
      // We already have write access to this actor locally (GM, or we
      // happen to own it too) - handle the prompt (or the forced-true
      // shortcut) right here, no transport needed.
      const result = await handlePromptManagedHackMode({ ...data, forced });
      return result.managed;
    }
    // No socketlib AND we don't own the target ourselves - there is no way
    // to ever reach its real owner's client, so managed mode must NOT be
    // forced blind here: every subsequent PvP message (opening the
    // defender's view, broadcasting state, relaying their actions) would
    // silently no-op the same way, leaving the defender permanently unable
    // to see or do anything - confirmed live as exactly that. Fall back to
    // the classic trace instead.
    if (forced) {
      ui.notifications?.warn?.(
        "socketlib is required for managed PvP hacking against another user's target - using the standard trace instead."
      );
    }
    return false;
  }

  const owner = findTokenControllers(targetActor)[0];
  if (!owner) {
    const result = await handlePromptManagedHackMode({ ...data, forced });
    return result.managed;
  }

  const result = await socket.executeAsUser("promptManagedHackMode", owner.id, {
    ...data,
    forced
  });
  return result?.managed ?? forced;
}

export type NodeHackMode = "managed" | "auto-time" | "auto-points";

interface NodeHackModePromptData {
  attackerName: string;
  targetName?: string;
  /** Whether "Managed" is even an option - Node Hacker's managed mode needs a single real
   * target already paired with the attacker in the active combat encounter (see
   * shouldRunManaged in node-hacker-hacking.ts). Omitted entirely otherwise. */
  canManage: boolean;
}

/**
 * Shown on the GM's own client - unlike HoloSuite's requestManagedHackMode (which asked the
 * DEFENDING actor's owner), Node Hacker's managed mode always has the GM play the trace side
 * directly regardless of who owns the hacked actor, so the GM is who actually needs to
 * choose. Picks between a live managed trace and the classic passive trace, and for the
 * latter, which of the two "prior pvp code" trace flavors to use (see
 * holosuite-node-intrusion-patch.ts's checkDetection): a timed countdown that only starts
 * once a node attempt first fails, or a meter that only grows on failure, scaled by the
 * failed node's difficulty.
 */
async function handlePromptNodeHackMode(
  data: NodeHackModePromptData
): Promise<{ mode: NodeHackMode }> {
  const options = [
    `<option value="auto-time">Auto - Timed Countdown</option>`,
    `<option value="auto-points" selected>Auto - Failure Meter</option>`
  ];
  if (data.canManage) {
    options.unshift(
      `<option value="managed">Managed (I play the trace live)</option>`
    );
  }

  // @ts-expect-error - Foundry DialogV2 is not typed in the current version
  const mode = await globalThis.foundry.applications.api.DialogV2.prompt({
    window: { title: "Incoming Hack" },
    // Foundry's own `.form-group` lays out label+input as a horizontal row, which reads fine
    // for a short label but wraps badly once the label is this much descriptive text - the
    // description goes in its own paragraph instead, with a short, separate stacked label.
    content: `<p><strong>${data.attackerName}</strong> is attempting to hack${data.targetName ? ` <strong>${data.targetName}</strong>` : ""}.</p><div class="form-group" style="display:flex;flex-direction:column;align-items:stretch;gap:4px;"><label>Run this trace as:</label><select name="mode">${options.join("")}</select></div>`,
    ok: {
      label: "Start",
      callback: (_event: Event, button: any) => button.form.elements.mode.value
    },
    rejectClose: false
  });
  return { mode: (mode as NodeHackMode) ?? "auto-points" };
}

/** Requests the managed-vs-auto (and auto trace flavor) choice from the GM specifically. */
export async function requestNodeHackMode(
  data: NodeHackModePromptData
): Promise<NodeHackMode> {
  // @ts-expect-error - Foundry game.user global
  if (game.user?.isGM) {
    const result = await handlePromptNodeHackMode(data);
    return result.mode;
  }
  if (!socket) {
    ui.notifications?.warn?.(
      "socketlib is required to ask the GM how to run this hack - defaulting to a failure-meter trace."
    );
    return "auto-points";
  }
  const result = await socket.executeAsGM("promptNodeHackMode", data);
  return result?.mode ?? "auto-points";
}

interface CloseHackSpectatorData {
  liveSessionId: string;
}

/**
 * Finds the rendered read-only hack spectator app for a live session via
 * Foundry's own canonical ApplicationV2 registry - NOT HoloSuite's internal
 * `pe`/`Q` bookkeeping maps (api.getActiveApp() reads `pe`). Confirmed live:
 * by the time this runs, HoloSuite's own live-end handling has already run
 * first (it always accompanies our broadcast) and already emptied `pe` for
 * this session - getActiveApp() reliably finds nothing, yet the window is
 * still visibly on screen. Foundry itself still knows about the instance
 * (it's still rendered) regardless of what HoloSuite's own bookkeeping
 * thinks, so this looks there instead.
 */
function findHackSpectatorApp(liveSessionId: string): any | null {
  // @ts-expect-error - Foundry ApplicationV2 registry
  const instances = globalThis.foundry?.applications?.instances;
  if (!instances?.values) return null;
  for (const app of instances.values()) {
    if (app?.readOnly && app?.liveSessionId === liveSessionId) return app;
  }
  return null;
}

/**
 * Removes any `.holosuite-hacking-window` DOM element that isn't backed by
 * a live entry in Foundry's own ApplicationV2 registry - confirmed live:
 * by the time our close broadcast is handled, HoloSuite's own live-end
 * handling has already run (it always accompanies it) and Foundry itself
 * no longer knows about the instance either (findHackSpectatorApp finds
 * nothing) - meaning the DOM element genuinely got orphaned during
 * HoloSuite's own close() (its bookkeeping and Foundry's own state both
 * consider it gone, but the element itself was never detached). There is
 * no live app reference left to close cleanly at this point, so this is a
 * direct, blunt sweep instead - safe because a *live* hack (this player's
 * own, or another live one) is always still tracked in the instances
 * registry and therefore skipped here.
 */
function removeOrphanedHackWindows(): number {
  const elements = document.querySelectorAll(".holosuite-hacking-window");
  // @ts-expect-error - Foundry ApplicationV2 registry
  const instances = globalThis.foundry?.applications?.instances;
  const liveElements = new Set<Element>();
  if (instances?.values) {
    for (const app of instances.values()) {
      if (app?.element) liveElements.add(app.element as Element);
    }
  }
  let removed = 0;
  elements.forEach(el => {
    if (!liveElements.has(el)) {
      el.remove();
      removed += 1;
    }
  });
  return removed;
}

/**
 * Closes a hack spectator window directly, bypassing HoloSuite's own
 * close()/onLiveEnd chain entirely (see findHackSpectatorApp) - a normal
 * close() attempt first (for correct internal state/cleanup, in case it
 * still works here), then a direct DOM sweep of orphaned windows as a hard
 * fallback, since close() alone was confirmed to leave the element on
 * screen even when both HoloSuite's own and Foundry's own bookkeeping
 * already considered the app gone.
 */
function tryCloseHackSpectator(liveSessionId: string): boolean {
  const app = findHackSpectatorApp(liveSessionId);
  if (app) {
    try {
      app.close?.({ force: true });
    } catch (err) {
      console.warn("faserip | closeHackSpectator: close() threw", err);
    }
    try {
      app.element?.remove?.();
    } catch (err) {
      console.warn("faserip | closeHackSpectator: element removal threw", err);
    }
  }
  const removed = removeOrphanedHackWindows();
  return !!app || removed > 0;
}

function handleCloseHackSpectator(data: CloseHackSpectatorData): void {
  tryCloseHackSpectator(data.liveSessionId);
  // Whether or not the app was found/attempted above, HoloSuite's own
  // live-end handling (which always fires alongside this message) may
  // still be mid-render - retry once shortly after it settles. Harmless
  // no-op if it already closed.
  globalThis.setTimeout(() => tryCloseHackSpectator(data.liveSessionId), 250);
}

/**
 * Broadcasts to every connected client to close their read-only HoloSuite
 * hack spectator view for the given live session, if they have one open.
 * See handleCloseHackSpectator for why this exists alongside (not instead
 * of) HoloSuite's own live-end message.
 */
export function broadcastCloseHackSpectator(liveSessionId: string): void {
  if (!socket || !liveSessionId) return;
  socket.executeForEveryone("closeHackSpectator", { liveSessionId });
}

interface SetDoorLockStateData {
  wallUuid: string;
  ds: number;
}

/** Runs on a GM client (or locally if the caller already is GM) - only a
 * GM typically holds update permission on Wall documents. */
async function handleSetDoorLockState(
  data: SetDoorLockStateData
): Promise<boolean> {
  // @ts-expect-error - Foundry global fromUuid
  const wall = (await fromUuid(data.wallUuid)) as any;
  if (!wall) return false;
  await wall.update({ ds: data.ds });
  return true;
}

/**
 * Sets a door's core Wall document `ds` (door state) field directly,
 * routed through a GM client via socketlib when the caller isn't GM.
 *
 * This exists because LocknKey's own PickHoveredLock()/BreakHoveredLock()
 * API functions don't actually apply a caller-determined success/failure -
 * they run their own internal dice roll against the lock's configured DC
 * (via onatemptedcircumventLock), entirely independent of any check already
 * resolved on this system's side, and that whole request chain silently
 * no-ops if there's no active GM client connected. Since core's door
 * lock/unlock visual state is just the standard `ds` field (LOCKED = 2,
 * CLOSED = 0 - confirmed against LocknKey's own ToggleDoorLock, which does
 * nothing more than flip this same field), setting it directly here - once
 * this system's own FASERIP check has already determined success - bypasses
 * LocknKey's incompatible roll pipeline entirely instead of fighting it.
 */
export async function requestSetDoorLockState(
  wallUuid: string,
  ds: number
): Promise<boolean> {
  // @ts-expect-error - Foundry game.user global
  if (game.user?.isGM) {
    return handleSetDoorLockState({ wallUuid, ds });
  }
  if (!socket) {
    console.warn(
      "FASERIP Socket | Socket not initialized - cannot update door lock state remotely"
    );
    return false;
  }
  return await socket.executeAsGM("setDoorLockState", { wallUuid, ds });
}

interface SetDoorHackRequiredColorData {
  wallUuid: string;
  /** A RequiredSuccessWireValue (see node-hacker-hacking.ts) - kept as
   * `unknown` here since this socket layer shouldn't need to import that
   * integration's types to move data across the wire. */
  value: unknown;
}

/** Runs on a GM client (or locally if the caller already is GM) - only a
 * GM typically holds update permission on Wall documents. */
async function handleSetDoorHackRequiredColor(
  data: SetDoorHackRequiredColorData
): Promise<boolean> {
  // @ts-expect-error - Foundry global fromUuid
  const wall = await fromUuid(data.wallUuid);
  if (!wall) return false;
  // @ts-expect-error - Wall document flags aren't typed for this module's scope
  await wall.setFlag("faserip", "hackRequiredColor", data.value);
  return true;
}

/**
 * Sets a door Wall document's minimum required hack success value (see
 * door-hack-config.ts's getDoorRequiredSuccess/RequiredSuccessWireValue),
 * routed through a GM client via socketlib when the caller isn't GM -
 * mirrors requestSetDoorLockState above for the same reason (Wall documents
 * are normally GM-only to update).
 */
export async function requestSetDoorHackRequiredColor(
  wallUuid: string,
  value: unknown
): Promise<boolean> {
  // @ts-expect-error - Foundry game.user global
  if (game.user?.isGM) {
    return handleSetDoorHackRequiredColor({ wallUuid, value });
  }
  if (!socket) {
    console.warn(
      "FASERIP Socket | Socket not initialized - cannot update door hack required color remotely"
    );
    return false;
  }
  return await socket.executeAsGM("setDoorHackRequiredColor", {
    wallUuid,
    value
  });
}

interface SetDoorHackGraphNameData {
  wallUuid: string;
  graphName: string;
}

/** Runs on a GM client (or locally if the caller already is GM) - only a
 * GM typically holds update permission on Wall documents. */
async function handleSetDoorHackGraphName(
  data: SetDoorHackGraphNameData
): Promise<boolean> {
  // @ts-expect-error - Foundry global fromUuid
  const wall = await fromUuid(data.wallUuid);
  if (!wall) return false;
  // @ts-expect-error - Wall document flags aren't typed for this module's scope
  await wall.setFlag("faserip", "hackGraphName", data.graphName);
  return true;
}

/**
 * Sets a door Wall document's Node Designer graph name (see
 * door-hack-config.ts's getDoorHackGraphName), routed through a GM client
 * via socketlib when the caller isn't GM - mirrors
 * requestSetDoorHackRequiredColor above for the same reason (Wall documents
 * are normally GM-only to update).
 */
export async function requestSetDoorHackGraphName(
  wallUuid: string,
  graphName: string
): Promise<boolean> {
  // @ts-expect-error - Foundry game.user global
  if (game.user?.isGM) {
    return handleSetDoorHackGraphName({ wallUuid, graphName });
  }
  if (!socket) {
    console.warn(
      "FASERIP Socket | Socket not initialized - cannot update door hack graph name remotely"
    );
    return false;
  }
  return await socket.executeAsGM("setDoorHackGraphName", {
    wallUuid,
    graphName
  });
}

/**
 * Request a defense response from the target's owner
 * Called by the attacker's client
 */
const DEFENSE_POLL_INTERVAL_MS = 3000;
const DEFENSE_POLL_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Poll the target actor's flags for a resolution matching `promptId`. This
 * is a fallback for when the defender's client refreshed mid-prompt: the
 * direct socketlib RPC call below then hangs forever (its connection died),
 * but the recovered client (see checkPendingAttacksOnReady) writes the
 * eventual answer to a flag once the player responds, which every other
 * client - including this one - receives via normal Foundry document sync.
 */
function pollForDefenseResolution(
  targetActor: FaseripActor,
  promptId: string
): { promise: Promise<DefenseResponse | null>; cancel: () => void } {
  let cancelled = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const promise = new Promise<DefenseResponse | null>(resolve => {
    const start = Date.now();
    timer = setInterval(async () => {
      if (cancelled) return;
      if (Date.now() - start > DEFENSE_POLL_TIMEOUT_MS) {
        clearInterval(timer);
        resolve(null);
        return;
      }
      const resolution = targetActor.getFlag("faserip", "defenseResolution") as
        | DefenseResolutionFlag
        | undefined;
      if (resolution && resolution.promptId === promptId) {
        clearInterval(timer);
        await targetActor.unsetFlag("faserip", "defenseResolution");
        resolve(resolution.response);
      }
    }, DEFENSE_POLL_INTERVAL_MS);
  });

  return {
    promise,
    cancel: () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    }
  };
}

export async function requestDefenseResponse(
  data: DefensePromptData
): Promise<DefenseResponse | null> {
  // Get the target actor
  let targetActor: FaseripActor | undefined;
  if (data.targetTokenId) {
    const token = canvas?.tokens?.get(data.targetTokenId);
    targetActor = token?.actor as FaseripActor | undefined;
  } else {
    // @ts-expect-error - Foundry game.actors collection
    targetActor = game.actors?.find(
      (a: FaseripActor) => a.id === data.targetActorId
    ) as FaseripActor | undefined;
  }

  if (!targetActor) {
    console.error("FASERIP Socket | Target actor not found");
    return null;
  }

  if (!socket) {
    console.warn(
      "FASERIP Socket | Socket not initialized - falling back to local"
    );
    // Fallback: handle locally if user is GM or owns the target
    // @ts-expect-error - Foundry game.user global
    if (game.user?.isGM || targetActor.isOwner) {
      return await handleDefensePrompt(data);
    }
    console.error("FASERIP Socket | Cannot handle defense locally");
    return null;
  }

  // Generate unique prompt ID for tracking
  const promptId = foundry.utils.randomID();
  data.promptId = promptId;

  // Find users who could handle this defense
  const potentialControllers = findTokenControllers(targetActor);

  if (potentialControllers.length === 0) {
    console.warn("FASERIP Socket | No controllers found - taking hit");
    return { defenseType: "takeHit" };
  }

  // If only one user, just send to them - racing against the flag-poll
  // fallback in case their client refreshes mid-prompt (see
  // pollForDefenseResolution).
  if (potentialControllers.length === 1) {
    const user = potentialControllers[0];
    const poll = pollForDefenseResolution(targetActor, promptId);
    try {
      const response = await Promise.race([
        socket.executeAsUser("promptDefense", user.id, data),
        poll.promise
      ]);
      return finalizeDefenseResponse(response);
    } finally {
      poll.cancel();
    }
  }

  // Multiple GMs - race condition handling (first to respond wins)

  let firstResponseReceived = false;
  let winningResponse: DefenseResponse | null = null;
  let resolveWinner: ((value: DefenseResponse | null) => void) | null = null;

  const winnerPromise = new Promise<DefenseResponse | null>(resolve => {
    resolveWinner = resolve;
  });

  const gmPromises = potentialControllers.map((user: any) =>
    socket.executeAsUser("promptDefense", user.id, data).then((result: any) => {
      // First valid response wins (including "takeHit")
      if (!firstResponseReceived && result !== null) {
        firstResponseReceived = true;
        winningResponse = result;

        // Cancel all other prompts (even if this user took the hit)
        potentialControllers.forEach((otherUser: any) => {
          if (otherUser.id !== user.id) {
            socket.executeAsUser("cancelDefensePrompt", otherUser.id, {
              promptId,
              winnerUserId: user.id
            });
          }
        });

        resolveWinner?.(result);
      }
      return result;
    })
  );

  // Wait for first response (direct, or via the flag-poll fallback if every
  // controller's client refreshed mid-prompt) or all timeouts
  const poll = pollForDefenseResolution(targetActor, promptId);
  let response: DefenseResponse | null;
  try {
    response = await Promise.race([
      winnerPromise,
      Promise.all(gmPromises).then(() => winningResponse),
      poll.promise
    ]);
  } finally {
    poll.cancel();
  }

  if (!response) {
    console.warn("FASERIP Socket | No response - defaulting to takeHit");
    return { defenseType: "takeHit" };
  }

  return finalizeDefenseResponse(response);
}

/** Reconstruct non-JSON-serializable fields (actor reference, Roll object)
 * on a defense response received from another client. */
function finalizeDefenseResponse(
  response: DefenseResponse | null
): DefenseResponse | null {
  if (!response) {
    return { defenseType: "takeHit" };
  }

  const withExtras = response as DefenseResponse & {
    _targetActor?: FaseripActor;
  };

  if (withExtras._targetActorId) {
    // @ts-expect-error - Foundry game.actors collection
    withExtras._targetActor = game.actors?.find(
      (a: FaseripActor) => a.id === withExtras._targetActorId
    ) as FaseripActor | undefined;
  }

  if (withExtras._rollJSON) {
    (withExtras as any)._rollObject = Roll.fromData(withExtras._rollJSON);
  }

  return withExtras;
}

/**
 * Find users who can control this token (owner or GM)
 */
export function findTokenControllers(actor: FaseripActor): User[] {
  // First, find all non-GM users who own the actor
  const playerOwners: User[] =
    // @ts-expect-error - Foundry game.users collection
    game.users?.filter(
      (user: User) =>
        user.active && !user.isGM && actor.testUserPermission(user, "OWNER")
    ) || [];

  // If there are player owners, only return them (exclude GMs)
  if (playerOwners.length > 0) {
    return playerOwners;
  }

  // If no players own the actor, return GMs (for unowned NPCs)
  const gmOwners: User[] =
    // @ts-expect-error - Foundry game.users collection
    game.users?.filter(
      (user: User) =>
        user.active && user.isGM && actor.testUserPermission(user, "OWNER")
    ) || [];

  return gmOwners;
}

/**
 * Handle a defense prompt on the defender's client
 * Shows the defense modal and waits for user response
 * This function is called remotely via socketlib
 */
async function handleDefensePrompt(
  data: DefensePromptData
): Promise<DefenseResponse | null> {
  // Get the target actor and token
  let targetActor: FaseripActor | undefined;
  let targetToken: Token | undefined;
  if (data.targetTokenId) {
    targetToken = canvas?.tokens?.placeables.find(
      (t: Token) => t.id === data.targetTokenId
    );
    targetActor = targetToken?.actor as FaseripActor | undefined;
  } else {
    // @ts-expect-error - Foundry game.actors collection
    targetActor = game.actors?.find(
      (a: FaseripActor) => a.id === data.targetActorId
    ) as FaseripActor | undefined;
  }

  if (!targetActor) {
    console.error("FASERIP Socket | Target actor not found");
    return { defenseType: "takeHit" };
  }

  // Check if target is stunned - stunned enemies cannot defend
  let isStunned = false;
  if (targetToken && targetToken.actor) {
    // For both linked and unlinked tokens, check the token's actor
    // Note: Foundry uses "stun" as the status ID, not "stunned"
    const hasStatusEffectResult =
      // @ts-expect-error - hasStatusEffect may not be in types
      targetToken.actor.hasStatusEffect?.("stun") || false;

    // Also check statuses collection directly as fallback
    const statusesArray = Array.from(targetToken.actor.statuses || []);

    isStunned = hasStatusEffectResult || statusesArray.includes("stun");
  } else if (targetActor) {
    // Fallback: check actor directly if no token
    // @ts-expect-error - hasStatusEffect may not be in types
    isStunned = targetActor.hasStatusEffect?.("stun") || false;
  }

  if (isStunned) {
    // Don't create chat message here - let the caller handle it to avoid duplicates
    return { defenseType: "takeHit" };
  }

  // Security check - verify this user owns the target
  // @ts-expect-error - Foundry game.user global
  if (!game.user?.isGM && !targetActor.isOwner) {
    console.warn(
      "FASERIP Socket | User doesn't own target - returning takeHit"
    );
    return { defenseType: "takeHit" };
  }

  // Determine which attribute the defender should use
  let defenseAttribute: string;
  switch (data.attackType) {
    case "melee":
      defenseAttribute = "Fighting";
      break;
    case "ranged":
    case "thrown":
      defenseAttribute = "Agility";
      break;
    case "psyche":
      defenseAttribute = "Psyche";
      break;
    case "strength":
      defenseAttribute = "Strength";
      break;
    default:
      defenseAttribute = "Fighting";
  }

  // Dead targets cannot defend at all; unconscious targets cannot physically
  // defend, but can still use mental defenses
  if (isActorDead(targetActor)) {
    return { defenseType: "takeHit" };
  }
  if (
    (isActorUnconscious(targetActor) || cannotPhysicallyDefend(targetActor)) &&
    isPhysicalDefenseAttribute(defenseAttribute)
  ) {
    return { defenseType: "takeHit" };
  }

  // Get defender's attribute value
  const system = targetActor.system as any;
  const defenseAttr = getEffectiveAttributeData(
    targetActor,
    defenseAttribute.toLowerCase() as any
  );
  if (!defenseAttr) {
    console.error("FASERIP Socket | Defense attribute not found");
    return { defenseType: "takeHit" };
  }

  const promptId = data.promptId || foundry.utils.randomID();

  // Find applicable defense talents
  const talents = system.talents || [];
  const defenseAttributeLower = defenseAttribute.toLowerCase();
  const applicableTalents = talents.filter((t: any) => {
    const talentName = t.name.toLowerCase();
    // Check if talent applies to this defense attribute
    // Common defense talents: Martial Arts, Dodging, Blocking, Combat Sense, etc.
    if (defenseAttributeLower === "fighting") {
      return (
        talentName.includes("martial") ||
        talentName.includes("block") ||
        talentName.includes("combat") ||
        talentName.includes("melee") ||
        talentName.includes("parry")
      );
    } else if (defenseAttributeLower === "agility") {
      return (
        talentName.includes("dodge") ||
        talentName.includes("evasion") ||
        talentName.includes("acrobat") ||
        talentName.includes("reflex")
      );
    } else if (defenseAttributeLower === "psyche") {
      return (
        talentName.includes("mental") ||
        talentName.includes("resist") ||
        talentName.includes("willpower")
      );
    } else if (defenseAttributeLower === "strength") {
      return (
        talentName.includes("wrestling") ||
        talentName.includes("grappl") ||
        talentName.includes("wrestl")
      );
    }
    return false;
  });

  const talentNames = applicableTalents.map((t: any) => t.name);
  const talentCS = applicableTalents.reduce(
    (sum: number, t: any) => sum + (t.bonus || 0),
    0
  );

  // Persist that a dialog is about to be shown, so if this client refreshes
  // before the player responds, the `ready` hook can detect it and re-show
  // the same prompt instead of it silently vanishing (see checkPendingAttacksOnReady).
  const pendingFlag: PendingAttackFlag = {
    ...data,
    promptId,
    createdAt: Date.now()
  };
  await targetActor.setFlag("faserip", "pendingAttack", pendingFlag);

  // Create dialog instance BEFORE showing it so we can track and cancel it
  const dialog = new VueDialog(
    DefenseResponseModal,
    {
      targetActor,
      attackerName: data.attackerName,
      attackRoll: data.attackRoll,
      attackType: data.attackType,
      attackAttribute: data.attackAttribute,
      attackResult: data.attackResult,
      attackRank: data.attackRank,
      powerName: data.powerName,
      defenseAttribute,
      defenseRank: defenseAttr.rank,
      defenseValue: defenseAttr.value,
      talentNames: talentNames.length > 0 ? talentNames : undefined,
      talentCS: talentCS > 0 ? talentCS : undefined,
      comboIndex: data.comboIndex,
      comboTotal: data.comboTotal
    },
    {
      window: {
        title: "Incoming Attack!",
        icon: "fas fa-shield",
        modal: false
      },
      position: {
        width: 450
      }
    }
  );

  // Store prompt for cancellation BEFORE showing the dialog
  const dialogPromise = new Promise<DefenseResponse | null>(resolve => {
    activeDefensePrompts.set(promptId, { dialog, resolve });
  });

  // Render the dialog
  await dialog.render(true);

  // Wait for either the dialog result or external cancellation
  const result = await Promise.race([
    dialog.wait() as Promise<DefenseResponse | null>,
    dialogPromise
  ]);

  // Clean up the prompt from tracking
  activeDefensePrompts.delete(promptId);

  let response: DefenseResponse;
  if (!result || result.defenseType === "takeHit") {
    // No response means cancellation by another GM (multi-GM race)
    response = { defenseType: "takeHit" };
  } else {
    // Build response with roll data
    response = {
      defenseType: result.defenseType,
      defenseRoll: result.defenseRoll,
      defenseAttribute: result.defenseAttribute,
      defended: result.defended,
      _rollJSON: result._rollJSON,
      _defenseSuccess: result._defenseSuccess,
      _resultText: result._resultText,
      _resultClass: result._resultClass,
      _targetActorId: targetActor.id!,
      // @ts-expect-error - Foundry game.user global
      _respondingUserId: game.user?.id,
      _isUltimateBotch: result._isUltimateBotch,
      _isBotch: result._isBotch
    };
  }

  // Resolve the persisted prompt: clear the "still pending" flag and record
  // the outcome so an attacker whose original RPC call died (because this
  // client had refreshed and just recovered the prompt) can pick it up by
  // polling instead of only awaiting the now-dead direct response.
  await targetActor.unsetFlag("faserip", "pendingAttack");
  const resolutionFlag: DefenseResolutionFlag = { promptId, response };
  await targetActor.setFlag("faserip", "defenseResolution", resolutionFlag);

  return response;
}

/**
 * On login/reload, re-show any defense prompt(s) that were left unresolved
 * on an actor this user owns (because this client refreshed while the
 * dialog was open). Stale prompts (older than PENDING_ATTACK_STALE_MS) are
 * auto-resolved as a take-hit instead of being shown, to avoid getting
 * stuck forever if a prompt is truly abandoned.
 */
async function checkPendingAttacksOnReady(): Promise<void> {
  const actors = (game.actors ?? []) as FaseripActor[];

  for (const actor of actors) {
    if (!actor.isOwner) continue;

    const pending = actor.getFlag("faserip", "pendingAttack") as
      | PendingAttackFlag
      | undefined;
    if (!pending) continue;

    if (Date.now() - pending.createdAt > PENDING_ATTACK_STALE_MS) {
      console.warn(
        `FASERIP Socket | Discarding stale pending attack prompt on ${actor.name} (auto-resolving as take hit)`
      );
      await actor.unsetFlag("faserip", "pendingAttack");
      await actor.setFlag("faserip", "defenseResolution", {
        promptId: pending.promptId,
        response: { defenseType: "takeHit" }
      } as DefenseResolutionFlag);
      continue;
    }

    console.log(
      `FASERIP Socket | Re-showing recovered defense prompt on ${actor.name}`
    );
    const response = await handleDefensePrompt(pending);
    // Some paths through handleDefensePrompt (stunned/dead/unconscious/not
    // owner) return early without going through the dialog and therefore
    // without writing pendingAttack/defenseResolution flags at all - ensure
    // both are always settled here so a polling attacker always gets an answer.
    await actor.unsetFlag("faserip", "pendingAttack");
    await actor.setFlag("faserip", "defenseResolution", {
      promptId: pending.promptId,
      response: response ?? { defenseType: "takeHit" }
    } as DefenseResolutionFlag);
  }
}

/**
 * Handle canceling a defense prompt (when another GM responds first)
 */
function handleCancelDefensePrompt(data: {
  promptId: string;
  winnerUserId?: string;
}): void {
  const prompt = activeDefensePrompts.get(data.promptId);
  if (prompt) {
    prompt.dialog?.close();
    prompt.resolve(null);
    activeDefensePrompts.delete(data.promptId);
  }
}

/**
 * Request a counter-attack response from the defender's owner
 * Called after a successful defense that allows counter-attack
 */
export async function requestCounterAttackResponse(
  data: CounterAttackPromptData
): Promise<CounterAttackResponse | null> {
  // Get the defender actor
  let defenderActor: FaseripActor | undefined;
  if (data.defenderTokenId) {
    const token = canvas?.tokens?.get(data.defenderTokenId);
    defenderActor = token?.actor as FaseripActor | undefined;
  } else {
    // @ts-expect-error - Foundry game.actors collection
    defenderActor = game.actors?.find(
      (a: FaseripActor) => a.id === data.defenderActorId
    ) as FaseripActor | undefined;
  }

  if (!defenderActor) {
    console.error("FASERIP Socket | Defender actor not found");
    return { counterAttack: false };
  }

  if (!socket) {
    console.warn(
      "FASERIP Socket | Socket not initialized - falling back to local"
    );
    // Fallback: handle locally if user is GM or owns the defender
    // @ts-expect-error - Foundry game.user global
    if (game.user?.isGM || defenderActor.isOwner) {
      return await handleCounterAttackPrompt(data);
    }
    console.error("FASERIP Socket | Cannot handle counter-attack locally");
    return { counterAttack: false };
  }

  // Generate unique prompt ID for tracking
  const promptId = foundry.utils.randomID();
  data.promptId = promptId;

  // Find users who could handle this counter-attack
  const potentialControllers = findTokenControllers(defenderActor);

  if (potentialControllers.length === 0) {
    console.warn("FASERIP Socket | No controllers found - no counter-attack");
    return { counterAttack: false };
  }

  // If only one user, just send to them
  if (potentialControllers.length === 1) {
    const user = potentialControllers[0];
    return await socket.executeAsUser("promptCounterAttack", user.id, data);
  }

  // Multiple GMs - race condition handling (first to respond wins)

  const promises = potentialControllers.map((user: any) =>
    socket
      .executeAsUser("promptCounterAttack", user.id, data)
      .then((response: CounterAttackResponse | null) => ({
        response,
        userId: user.id
      }))
  );

  const firstResult = await Promise.race(promises);

  if (!firstResult || !firstResult.response) {
    return { counterAttack: false };
  }

  // Cancel other prompts
  for (const user of potentialControllers) {
    if (user.id !== firstResult.userId) {
      socket
        .executeAsUser("cancelCounterAttackPrompt", user.id, {
          promptId,
          winnerUserId: firstResult.userId
        })
        .catch((err: any) => {
          console.warn(
            "FASERIP Socket | Failed to cancel counter prompt for user:",
            user.id,
            err
          );
        });
    }
  }

  return firstResult.response;
}

/**
 * Handle counter-attack prompt on the defender's client
 * Shows VueDialog for choosing whether to counter-attack
 */
async function handleCounterAttackPrompt(
  data: CounterAttackPromptData
): Promise<CounterAttackResponse | null> {
  const promptId = data.promptId || foundry.utils.randomID();

  try {
    // Create cancellation promise (for multi-GM race conditions)
    let externalResolve:
      | ((value: CounterAttackResponse | null) => void)
      | null = null;
    const cancellationPromise = new Promise<CounterAttackResponse | null>(
      resolve => {
        externalResolve = resolve;
      }
    );

    // Create the dialog (but don't await show() - we need to track it first)
    const dialog = new VueDialog(
      CounterAttackModal,
      {
        defenderName: data.defenderName,
        attackerName: data.attackerName,
        defenseRoll: data.defenseRoll,
        attackRoll: data.attackRoll,
        defenseResultColor: data.defenseResultColor,
        attackResultColor: data.attackResultColor,
        counterType: data.counterType
      },
      {
        window: { title: "Counter-Attack?" },
        position: { width: 500 }
      }
    );

    // Store dialog reference BEFORE showing it (for cancellation)
    if (externalResolve) {
      activeCounterPrompts.set(promptId, {
        dialog: dialog,
        resolve: externalResolve
      });
    }

    // Render the dialog
    await dialog.render(true);

    // Race between user response and external cancellation
    const result = (await Promise.race([
      dialog.wait(),
      cancellationPromise
    ])) as CounterAttackResponse | null;

    // Clean up
    activeCounterPrompts.delete(promptId);

    if (result) {
      // @ts-expect-error - Foundry game.user global
      result._respondingUserId = game.user?.id;
    }

    return result;
  } catch (error) {
    console.error("FASERIP Socket | Error in counter-attack prompt:", error);
    activeCounterPrompts.delete(promptId);
    return { counterAttack: false };
  }
}

/**
 * Cancel a counter-attack prompt (called when another user responds first)
 */
function handleCancelCounterAttackPrompt(data: {
  promptId: string;
  winnerUserId?: string;
}): void {
  const prompt = activeCounterPrompts.get(data.promptId);
  if (prompt) {
    prompt.dialog?.close();
    prompt.resolve({ counterAttack: false });
    activeCounterPrompts.delete(data.promptId);
  }
}

/**
 * Data structure for damage application
 */
export interface ApplyDamageData {
  targetActorId: string;
  targetTokenId?: string;
  damage: number;
  damageType?: string; // Type of damage (fire, cold, etc.) for resistance checking
  /** Typed damage components for multi-type attacks - overrides damage/damageType above when set. */
  damageComponents?: DamageComponent[];
  powerName?: string; // Name of attacking power for resistance messages
  armorPiercing?: string | null; // Armor-piercing rank (optional)
  armorRank?: string; // Target's armor rank (optional)
  hitCount?: number; // Number of hits for per-hit armor degradation
  hitDamages?: number[]; // Per-hit damage amounts (armor soaks each hit separately)
  targetArmorOnly?: boolean; // Attack is aimed at armor: ignores armor piercing, no overflow to health
  bypassArmor?: boolean; // Treat the target as unarmored (direct Health damage)
  bypassResistance?: boolean; // Skip resistance powers
  exactActor?: boolean; // The passed actor is authoritative: update exactly it (its token delta if synthetic), never a placed token of the same base actor
  silent?: boolean; // Suppress the resistance/life-link chat cards (integration API callers present their own)
  /** Integration-API context echoed into the faserip.preDamage / faserip.damageApplied hooks. */
  meta?: {
    requestId?: string | null;
    origin?: string | null;
    sourceUuid?: string | null;
    route?: string | null;
  };
  armorUpdates?: any[]; // Legacy: Deprecated - armor is now Item documents
  powerUpdates?: any[];
}

/** Full outcome of {@link applyDamageToResolvedActor}. */
export interface ApplyDamageOutcome {
  armorDamage: number;
  healthDamage: number;
  newArmorValue: number;
  newHealthValue: number;
  piercingResult?: ArmorPiercingResult;
  /** Raw per-type breakdown from the native damage pipeline. */
  detail?: DamageApplicationResult;
  /** Health damage redirected to a life-link partner instead. */
  lifeLinkRedirected?: number;
  /** True when a faserip.preDamage handler cancelled the damage. */
  cancelled?: boolean;
}

/**
 * Request damage application on the target owner's client
 * Called by the attacker's client after calculating damage
 */
export async function requestDamageApplication(
  targetActor: FaseripActor,
  damage: number,
  damageType?: string,
  powerName?: string,
  targetTokenId?: string,
  armorPiercing?: string | null,
  armorRank?: string,
  hitCount?: number,
  hitDamages?: number[],
  targetArmorOnly?: boolean,
  damageComponents?: DamageComponent[]
): Promise<{
  armorDamage: number;
  healthDamage: number;
  newArmorValue: number;
  newHealthValue: number;
  piercingResult?: ArmorPiercingResult;
} | null> {
  if (!socket) {
    console.warn(
      "FASERIP Socket | Socket not initialized - applying damage locally"
    );
    // Fallback: apply locally if user is GM or owns the target
    // @ts-expect-error - Foundry game.user global
    if (game.user?.isGM || targetActor.isOwner) {
      return await handleApplyDamage({
        targetActorId: targetActor.id!,
        targetTokenId,
        damage,
        damageType,
        damageComponents,
        powerName,
        armorPiercing,
        armorRank,
        hitCount,
        hitDamages,
        targetArmorOnly
      });
    }
    console.error("FASERIP Socket | Cannot apply damage locally");
    return null;
  }

  // Find the owner of the target
  const owner = findTokenControllers(targetActor)[0];
  if (!owner) {
    return await handleApplyDamage({
      targetActorId: targetActor.id!,
      targetTokenId,
      damage,
      damageType,
      damageComponents,
      powerName,
      armorPiercing,
      armorRank,
      hitCount,
      hitDamages,
      targetArmorOnly
    });
  }

  // Execute damage application on the owner's client
  const result = await socket.executeAsUser("applyDamage", owner.id, {
    targetActorId: targetActor.id!,
    targetTokenId,
    damage,
    damageType,
    damageComponents,
    powerName,
    armorPiercing,
    armorRank,
    hitCount,
    hitDamages,
    targetArmorOnly
  });

  return result;
}

/**
 * A resist roll an affected actor makes against a mass-effect power (see
 * utils/power-mass-effect.ts). `tier`: 0 = White, 1 = Green, 2 = Yellow,
 * 3 = Red, 4 = a natural 100.
 */
interface ResistPromptData {
  targetActorId: string;
  targetTokenId?: string;
  attribute: string; // "intuition", "psyche", ...
  powerName: string;
  sourceName: string; // who is using the power
}

export interface ResistRollResult {
  rolled: boolean; // false when no roll could be made
  tier: number;
}

/**
 * Runs on the affected actor's owner's client. Goes through the standard
 * attribute roll, which prompts for karma before and after the roll, so each
 * owner decides for their own actor whether to spend it.
 */
async function handleResistPrompt(
  data: ResistPromptData
): Promise<ResistRollResult> {
  let targetActor: FaseripActor | undefined;
  if (data.targetTokenId) {
    targetActor = canvas?.tokens?.get(data.targetTokenId)?.actor as
      | FaseripActor
      | undefined;
  }
  if (!targetActor) {
    // @ts-expect-error - Foundry game.actors collection
    targetActor = game.actors?.get(data.targetActorId) as
      | FaseripActor
      | undefined;
  }
  if (!targetActor) return { rolled: false, tier: 0 };

  // @ts-expect-error - Foundry game.user global
  if (!game.user?.isGM && !targetActor.isOwner) {
    return { rolled: false, tier: 0 };
  }

  const stat = getEffectiveAttributeData(
    targetActor,
    data.attribute.toLowerCase() as any
  );
  if (!stat) return { rolled: false, tier: 0 };

  const attributeLabel =
    data.attribute.charAt(0).toUpperCase() + data.attribute.slice(1);
  ui.notifications?.info(
    `${data.sourceName} uses ${data.powerName} on ${targetActor.name} - roll ${attributeLabel} to resist!`
  );

  // Imported lazily: FaseripRoll pulls in dialogs that import this module.
  const roll = await FaseripRoll.rollAttribute(
    attributeLabel,
    stat.rank,
    stat.value,
    0,
    targetActor,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    0,
    `Resisting ${data.powerName}`
  );
  if (!roll) return { rolled: false, tier: 0 };

  const total = roll.roll.total || 0;
  let tier = 0;
  if (total === 100) tier = 4;
  else if (roll.result === RollResult.Red) tier = 3;
  else if (roll.result === RollResult.Yellow) tier = 2;
  else if (roll.result === RollResult.Green) tier = 1;
  return { rolled: true, tier };
}

/**
 * Ask the owner of an affected actor to make a resist roll. Falls back to
 * the GM when nobody who owns it is online, and to rolling locally when
 * socketlib isn't available.
 */
export async function requestResistRoll(
  targetActor: FaseripActor,
  targetTokenId: string | undefined,
  data: Omit<ResistPromptData, "targetActorId" | "targetTokenId">
): Promise<ResistRollResult> {
  const payload: ResistPromptData = {
    ...data,
    targetActorId: targetActor.id!,
    targetTokenId
  };

  const controllers = findTokenControllers(targetActor);
  // @ts-expect-error - Foundry game.user global
  const me = game.user;

  if (!socket || controllers.some(u => u.id === me?.id)) {
    return await handleResistPrompt(payload);
  }
  if (controllers.length > 0) {
    return await socket.executeAsUser(
      "promptResist",
      controllers[0].id,
      payload
    );
  }
  return await socket.executeAsGM("promptResist", payload);
}

export async function requestStatDebuffApplication(
  targetActor: FaseripActor,
  data: ApplyStatDebuffData
): Promise<ApplyStatDebuffData | null> {
  if (!socket) {
    // @ts-expect-error - Foundry game.user global
    if (game.user?.isGM || targetActor.isOwner) {
      return await handleApplyStatDebuff(data);
    }
    return null;
  }

  const owner = findTokenControllers(targetActor)[0];
  if (!owner) {
    return await handleApplyStatDebuff(data);
  }

  return await socket.executeAsUser("applyStatDebuff", owner.id, data);
}

/**
 * Handle applying damage to an actor on the owner's client
 * This function is called remotely via socketlib
 */
async function handleApplyDamage(data: ApplyDamageData): Promise<{
  armorDamage: number;
  healthDamage: number;
  newArmorValue: number;
  newHealthValue: number;
  piercingResult?: ArmorPiercingResult;
} | null> {
  // Get the target actor - prioritize token actor for unlinked tokens
  let targetActor: FaseripActor | undefined;

  // First try to get actor from token (for unlinked tokens)
  if (data.targetTokenId) {
    const token = canvas?.tokens?.placeables.find(
      (t: Token) => t.id === data.targetTokenId
    );
    if (token) {
      targetActor = token.actor as FaseripActor;
    }
  }

  // Fall back to world actor if no token found
  if (!targetActor) {
    // @ts-expect-error - Foundry game.actors collection
    targetActor = game.actors?.find(
      (a: FaseripActor) => a.id === data.targetActorId
    ) as FaseripActor | undefined;
  }

  if (!targetActor) {
    console.error("FASERIP Socket | Target actor not found");
    return null;
  }

  // Security check - verify this user owns the target
  // @ts-expect-error - Foundry game.user global
  if (!game.user?.isGM && !targetActor.isOwner) {
    console.warn(
      "FASERIP Socket | User doesn't own target - cannot apply damage"
    );
    return null;
  }

  const outcome = await applyDamageToResolvedActor(targetActor, data);
  if (!outcome || outcome.cancelled) return null;
  return {
    armorDamage: outcome.armorDamage,
    healthDamage: outcome.healthDamage,
    newArmorValue: outcome.newArmorValue,
    newHealthValue: outcome.newHealthValue,
    piercingResult: outcome.piercingResult
  };
}

/**
 * Apply damage to an already-resolved, already-authorized actor: armor soak
 * and degradation, resistance, life-link, health write, token-bar refresh.
 * The single authoritative damage path - the combat socket handler and the
 * integration API (api/combat.ts) both go through here. Callers are
 * responsible for permission checks; the write needs GM/owner rights.
 *
 * Fires `faserip.preDamage` (cancellable) before and `faserip.damageApplied`
 * after the authoritative update has completed.
 */
export async function applyDamageToResolvedActor(
  targetActor: FaseripActor,
  data: ApplyDamageData
): Promise<ApplyDamageOutcome | null> {
  const before = snapshotResources(targetActor);
  const damageAmount =
    data.damageComponents && data.damageComponents.length > 0
      ? data.damageComponents.reduce((sum, c) => sum + c.amount, 0)
      : data.damage;

  // Let integrations veto or adjust the damage before anything is written
  const preDamage = {
    requestId: data.meta?.requestId ?? null,
    origin: data.meta?.origin ?? null,
    sourceUuid: data.meta?.sourceUuid ?? null,
    targetUuid: targetActor.uuid,
    route: data.meta?.route ?? "health-and-armor",
    amount: damageAmount,
    damageType: data.damageType ?? "physical",
    damageComponents: data.damageComponents ?? null,
    bypassArmor: !!data.bypassArmor,
    bypassResistance: !!data.bypassResistance,
    armorPiercing: data.armorPiercing ?? null,
    before
  };
  if (!callPreHook("faserip.preDamage", preDamage)) {
    return {
      armorDamage: 0,
      healthDamage: 0,
      newArmorValue: before.armor,
      newHealthValue: before.health,
      cancelled: true
    };
  }
  if (
    Number.isFinite(preDamage.amount) &&
    preDamage.amount !== damageAmount &&
    !(data.damageComponents && data.damageComponents.length > 1)
  ) {
    const adjusted = Math.max(0, Math.floor(preDamage.amount));
    if (data.damageComponents?.length === 1) {
      data = {
        ...data,
        damageComponents: [{ ...data.damageComponents[0], amount: adjusted }]
      };
    } else {
      data = { ...data, damage: adjusted };
    }
  }

  // Get degrading armor setting
  const degradingMode =
    (game.settings.get("faserip", "degradingArmor") as string) ?? "none";

  // @todo fix me later; don't cast to any.
  const system = targetActor.system as any;

  // CRITICAL: Clone powers array BEFORE damage application to avoid mutating source
  // (Armor is now handled via Item documents which are updated directly)
  const clonedPowers = system.powers ? [...system.powers] : [];

  // Use centralized damage application (updates armor items directly, mutates clonedPowers)
  const result = await applyDamageToActor({
    actor: targetActor,
    damage: data.damage,
    damageType: data.damageType,
    damageComponents: data.damageComponents,
    degradingArmorMode: degradingMode,
    armorPiercing: data.armorPiercing,
    armorRank: data.armorRank,
    hitCount: data.hitCount,
    hitDamages: data.hitDamages,
    targetArmorOnly: data.targetArmorOnly,
    bypassArmor: data.bypassArmor,
    bypassResistance: data.bypassResistance
  });

  // The flattened armorDamage/newArmorValue are only filled in for a
  // single-damage-type attack; for multi-type attacks total them from the
  // per-type breakdown so the messages and return value are always numbers.
  const perTypeResults = Object.values(result.perType ?? {});
  const armorDamage =
    result.armorDamage ??
    perTypeResults.reduce((sum, r) => sum + r.armorDamage, 0);
  const newArmorValue =
    result.newArmorValue ??
    perTypeResults.reduce((sum, r) => sum + r.newArmorValue, 0);

  // Life-link: redirect a % of the health damage just dealt onto a bonded
  // actor instead (see getActiveLifeLinkRedirect in utils/power-aura.ts).
  // Only the FINAL health-damage number is split (after armor/resistance) -
  // the redirected share is applied to the linked actor as-is, not re-run
  // through their own armor/resistance. Single hop only: the linked actor's
  // own life-link (if any) is not itself checked, to avoid infinite chains.
  let lifeLinkRedirected = 0;
  if (result.healthDamage > 0) {
    const redirect = getActiveLifeLinkRedirect(targetActor);
    if (redirect && redirect.redirectActor.id !== targetActor.id) {
      const redirectedAmount = Math.round(
        result.healthDamage * (redirect.percent / 100)
      );
      if (redirectedAmount > 0) {
        let redirectFormId = system.currentFormId;
        if (!redirectFormId && system.forms?.length > 0) {
          const primaryForm = system.forms.find((f: any) => f.isPrimary);
          redirectFormId = primaryForm ? primaryForm.id : system.forms[0].id;
        }
        if (!redirectFormId) redirectFormId = "default";

        result.healthDamage -= redirectedAmount;
        result.newHealthValue += redirectedAmount;
        system.healthByForm[redirectFormId] = result.newHealthValue;

        await requestLifeLinkRedirect(redirect.redirectActor, redirectedAmount);
        lifeLinkRedirected = redirectedAmount;

        if (!data.silent) {
          await ChatMessage.create({
            content: `<div class="fsr-chat-card">
            <h3>Life-Link</h3>
            <p><strong>${redirect.redirectActor.name}</strong> is bonded to <strong>${targetActor.name}</strong> and takes <strong>${redirectedAmount}</strong> of the health damage instead.</p>
          </div>`,
            speaker: ChatMessage.getSpeaker({ actor: targetActor })
          });
        }
      }
    }
  }

  // Show resistance chat messages if applicable
  if (data.silent) {
    // Integration callers present their own results
  } else if (result.resistanceRollResult) {
    const rr = result.resistanceRollResult;

    if (rr.completelyBlocked) {
      // Flat resistance completely blocked damage - no roll needed
      await ChatMessage.create({
        content: `<div class="fsr-chat-card fsr-success">
          <h3>Resistance: Complete Protection</h3>
          <p><strong>${targetActor.name}</strong>'s ${rr.resistancePower.name} (${formatRankDisplay(rr.resistanceRank)}: ${rr.resistanceValue}) completely blocks ${rr.incomingDamage} ${data.damageType} damage${data.powerName ? ` from <strong>${data.powerName}</strong>` : ""}!</p>
          <p class="fsr-rank-change">No roll needed - damage did not exceed resistance value</p>
        </div>`,
        speaker: ChatMessage.getSpeaker({ actor: targetActor })
      });
    } else {
      // Damage exceeded flat resistance - roll was made
      const colorClass =
        rr.colorResult === "red"
          ? "fsr-roll-red"
          : rr.colorResult === "yellow"
            ? "fsr-roll-yellow"
            : rr.colorResult === "green"
              ? "fsr-roll-green"
              : "fsr-roll-white";

      if (armorDamage > 0) {
        // Resistance applied to overflow after armor
        await ChatMessage.create({
          content: `<div class="fsr-chat-card">
            <h3>Resistance: Two-Stage Protection</h3>
            <p><strong>${targetActor.name}</strong>'s armor absorbed ${armorDamage} damage</p>
            <p><strong>${rr.resistancePower.name}</strong> (${formatRankDisplay(rr.resistanceRank)}): ${rr.resistanceValue} flat reduction</p>
            <p class="fsr-rank-change">${rr.incomingDamage} overflow - ${rr.resistanceValue} resistance = ${rr.overflowDamage} remaining</p>
            <p>Resistance Roll: <span class="${colorClass}">${rr.rollValue}</span> - <strong class="${colorClass}">${rr.colorResult?.toUpperCase()}</strong> result (${rr.resistancePercent}% reduction of overflow)</p>
            <p class="fsr-rank-change">${rr.overflowDamage} overflow → ${rr.finalDamage} final damage</p>
            <p><strong>Total resisted: ${rr.totalDamageResisted}</strong> (${rr.resistanceValue} flat + ${rr.damageResistedByRoll} roll)</p>
          </div>`,
          speaker: ChatMessage.getSpeaker({ actor: targetActor })
        });
      } else {
        // Resistance applied to all damage (no armor)
        await ChatMessage.create({
          content: `<div class="fsr-chat-card">
            <h3>Resistance: Two-Stage Protection</h3>
            <p><strong>${targetActor.name}</strong>'s ${rr.resistancePower.name} (${formatRankDisplay(rr.resistanceRank)}): ${rr.resistanceValue} flat reduction</p>
            <p class="fsr-rank-change">${rr.incomingDamage} damage - ${rr.resistanceValue} resistance = ${rr.overflowDamage} remaining</p>
            <p>Resistance Roll: <span class="${colorClass}">${rr.rollValue}</span> - <strong class="${colorClass}">${rr.colorResult?.toUpperCase()}</strong> result (${rr.resistancePercent}% reduction of overflow)</p>
            <p class="fsr-rank-change">${rr.overflowDamage} overflow → ${rr.finalDamage} final damage</p>
            <p><strong>Total resisted: ${rr.totalDamageResisted}</strong> (${rr.resistanceValue} flat + ${rr.damageResistedByRoll} roll)</p>
          </div>`,
          speaker: ChatMessage.getSpeaker({ actor: targetActor })
        });
      }
    }
  } else if (result.resistancePower && result.resistanceReduction) {
    // Legacy fallback for old resistance system (deprecated - kept for backward compatibility)
    if (armorDamage > 0) {
      // Resistance applied to overflow
      if (result.resistanceReduction >= result.originalDamage! - armorDamage) {
        // Complete resistance to overflow
        await ChatMessage.create({
          content: `<div class="fsr-chat-card fsr-success">
            <h3>Resistance: Complete Protection</h3>
            <p><strong>${targetActor.name}</strong>'s armor absorbed ${armorDamage} damage</p>
            <p><strong>${result.resistancePower.name}</strong> (${formatRankDisplay(result.resistancePower.rank)}: ${result.resistancePower.value}) completely resists ${result.resistanceReduction} overflow ${data.damageType} damage${data.powerName ? ` from <strong>${data.powerName}</strong>` : ""}!</p>
          </div>`,
          speaker: ChatMessage.getSpeaker({ actor: targetActor })
        });
      } else {
        // Partial resistance to overflow
        await ChatMessage.create({
          content: `<div class="fsr-chat-card">
            <h3>Resistance: Partial Protection</h3>
            <p><strong>${targetActor.name}</strong>'s armor absorbed ${armorDamage} damage</p>
            <p><strong>${result.resistancePower.name}</strong> (${formatRankDisplay(result.resistancePower.rank)}: ${result.resistancePower.value}) reduces overflow ${data.damageType} damage by ${result.resistanceReduction}</p>
            <p class="fsr-rank-change">${result.originalDamage! - armorDamage} → ${result.healthDamage} overflow damage</p>
          </div>`,
          speaker: ChatMessage.getSpeaker({ actor: targetActor })
        });
      }
    } else {
      // Resistance applied to all damage (no armor)
      if (result.resistanceReduction >= result.originalDamage!) {
        // Complete resistance
        await ChatMessage.create({
          content: `<div class="fsr-chat-card fsr-success">
            <h3>Resistance: Complete Immunity</h3>
            <p><strong>${targetActor.name}</strong>'s ${result.resistancePower.name} (${formatRankDisplay(result.resistancePower.rank)}: ${result.resistancePower.value}) completely resists ${result.originalDamage} ${data.damageType} damage${data.powerName ? ` from <strong>${data.powerName}</strong>` : ""}!</p>
          </div>`,
          speaker: ChatMessage.getSpeaker({ actor: targetActor })
        });
      } else {
        // Partial resistance
        await ChatMessage.create({
          content: `<div class="fsr-chat-card">
            <h3>Resistance: Partial Protection</h3>
            <p><strong>${targetActor.name}</strong>'s ${result.resistancePower.name} (${formatRankDisplay(result.resistancePower.rank)}: ${result.resistancePower.value}) reduces ${data.damageType} damage by ${result.resistanceReduction}</p>
            <p class="fsr-rank-change">${result.originalDamage} → ${result.healthDamage} damage</p>
          </div>`,
          speaker: ChatMessage.getSpeaker({ actor: targetActor })
        });
      }
    }
  }

  const currentFormId = system.currentFormId || "";

  // Build updates object using the cloned arrays (which now have mutations applied)
  const updates: Record<string, any> = {};

  // Add power updates - use cloned arrays (always update if actor has powers property)
  if (system.powers !== undefined) {
    updates["system.powers"] = clonedPowers;
  }

  // CRITICAL: Always add health updates (damage application modifies healthByForm)
  if (!system.healthByForm) {
    system.healthByForm = {};
  }
  updates["system.healthByForm"] = system.healthByForm;

  // Update actor with new values
  try {
    // CRITICAL: Get the specific token if token ID provided (for unlinked multi-target attacks)
    // Otherwise fall back to first active token
    const targetToken = data.exactActor
      ? null
      : data.targetTokenId
        ? canvas?.tokens?.placeables.find(
            (t: Token) => t.id === data.targetTokenId
          )?.document
        : targetActor.getActiveTokens()[0]?.document || null;
    // A synthetic (unlinked-token) actor resolved by UUID may belong to a token
    // that isn't on the viewed scene, so no placeable will be found for it.
    const resolvedTargetToken =
      targetToken ?? (targetActor.isToken ? (targetActor.token as any) : null);

    // Update the token document if it exists and is unlinked, otherwise update the actor
    if (resolvedTargetToken && !resolvedTargetToken.actorLink) {
      // Unlinked token: call update() on the SYNTHETIC ACTOR (not the token document).
      // In Foundry v13, the synthetic actor's update() routes to the token's ActorDelta
      // internally AND fires updateActor hooks, which triggers the complete bar refresh
      // pipeline — the same path that makes sheet-initiated damage work correctly.
      if (currentFormId) {
        updates["system.currentFormId"] = currentFormId;
      }

      await resolvedTargetToken.actor!.update(updates);

      // After the actor update, refresh bar caches and redraw
      const updatedActor = resolvedTargetToken.actor;
      if (updatedActor && resolvedTargetToken.object) {
        const actorSystem = updatedActor.system as BaseActorSystemData;
        const healthResource = actorSystem.resources?.health;
        const armorResource = actorSystem.resources?.armor;
        const tokenDoc = resolvedTargetToken as unknown as {
          bar1: { value: number; max: number };
          bar2: { value: number; max: number };
        };
        if (healthResource !== undefined) {
          tokenDoc.bar1.value = healthResource.value;
          tokenDoc.bar1.max = healthResource.max;
        }
        if (armorResource !== undefined) {
          tokenDoc.bar2.value = armorResource.value;
          tokenDoc.bar2.max = armorResource.max;
        }
        resolvedTargetToken.object.drawBars();
      }

      if (updatedActor?.sheet?.rendered) {
        updatedActor.sheet.render(false);
      }
    } else {
      // Linked actor or no token - update the base actor
      await targetActor.update(updates);

      // Force token bars to refresh
      const activeTokens = targetActor.getActiveTokens();
      for (const token of activeTokens) {
        token.drawBars();
      }
    }
  } catch (error) {
    console.error("FASERIP Socket | Error updating actor:", error);
    return null;
  }

  const after = snapshotResources(targetActor);
  const returnResult: ApplyDamageOutcome = {
    armorDamage,
    healthDamage: result.healthDamage,
    newArmorValue,
    newHealthValue: result.newHealthValue,
    piercingResult: result.piercingResult,
    detail: result,
    lifeLinkRedirected
  };

  // The authoritative update has completed - tell every client
  emitApiHook("faserip.damageApplied", {
    requestId: data.meta?.requestId ?? null,
    origin: data.meta?.origin ?? null,
    sourceUuid: data.meta?.sourceUuid ?? null,
    targetUuid: targetActor.uuid,
    route: data.meta?.route ?? "health-and-armor",
    damageType: data.damageType ?? "physical",
    requestedDamage: damageAmount,
    healthDamage: Math.max(0, before.health - after.health),
    armorDamage: Math.max(0, before.armor - after.armor),
    lifeLinkRedirected,
    before,
    after
  });
  if (before.armor !== after.armor) {
    emitApiHook("faserip.armorChanged", {
      requestId: data.meta?.requestId ?? null,
      origin: data.meta?.origin ?? null,
      sourceUuid: data.meta?.sourceUuid ?? null,
      targetUuid: targetActor.uuid,
      cause: "damage",
      before: before.armor,
      after: after.armor
    });
  }

  return returnResult;
}

/**
 * Life-link: apply a pre-computed, already-mitigated health-damage share to
 * a bonded actor (armor/resistance were already applied once to the original
 * target in handleApplyDamage - this is a raw health subtraction only, no
 * second mitigation pass). Routed through socket like requestDamageApplication
 * so it lands on the redirect actor's own owner's client.
 */
async function requestLifeLinkRedirect(
  targetActor: FaseripActor,
  amount: number
): Promise<void> {
  const data = { targetActorId: targetActor.id!, amount };

  if (!socket) {
    // @ts-expect-error - Foundry game.user global
    if (game.user?.isGM || targetActor.isOwner) {
      await handleApplyLifeLinkRedirect(data);
    }
    return;
  }

  const owner = findTokenControllers(targetActor)[0];
  if (!owner) {
    await handleApplyLifeLinkRedirect(data);
    return;
  }

  await socket.executeAsUser("applyLifeLinkRedirect", owner.id, data);
}

async function handleApplyLifeLinkRedirect(data: {
  targetActorId: string;
  amount: number;
}): Promise<void> {
  // @ts-expect-error - Foundry game.actors collection
  const targetActor = game.actors?.get(data.targetActorId) as
    | FaseripActor
    | undefined;
  if (!targetActor) {
    console.error("FASERIP Socket | Life-link redirect target not found");
    return;
  }

  // @ts-expect-error - Foundry game.user global
  if (!game.user?.isGM && !targetActor.isOwner) {
    console.warn("FASERIP Socket | User doesn't own life-link redirect target");
    return;
  }

  const system = targetActor.system as any;
  let currentFormId = system.currentFormId;
  if (!currentFormId && system.forms?.length > 0) {
    const primaryForm = system.forms.find((f: any) => f.isPrimary);
    currentFormId = primaryForm ? primaryForm.id : system.forms[0].id;
  }
  if (!currentFormId) currentFormId = "default";

  const healthByForm = system.healthByForm || {};
  const currentHealth =
    healthByForm[currentFormId] ?? system.resources?.health?.value ?? 0;
  const newHealthValue = Math.max(-20, currentHealth - data.amount);

  await targetActor.update({
    [`system.healthByForm.${currentFormId}`]: newHealthValue
  } as Record<string, unknown>);

  if (newHealthValue <= -20) {
    await targetActor.toggleStatusEffect("dead", { active: true });
  }

  for (const token of targetActor.getActiveTokens()) {
    token.drawBars();
  }
}

async function handleApplyStatDebuff(
  data: ApplyStatDebuffData
): Promise<ApplyStatDebuffData | null> {
  let targetActor: FaseripActor | undefined;

  if (data.targetTokenId) {
    const token = canvas?.tokens?.placeables.find(
      (t: Token) => t.id === data.targetTokenId
    );
    if (token) {
      targetActor = token.actor as FaseripActor;
    }
  }

  if (!targetActor) {
    // @ts-expect-error - Foundry game.actors collection
    targetActor = game.actors?.find(
      (a: FaseripActor) => a.id === data.targetActorId
    ) as FaseripActor | undefined;
  }

  if (!targetActor) {
    console.error("FASERIP Socket | Target actor not found for stat debuff");
    return null;
  }

  // @ts-expect-error - Foundry game.user global
  if (!game.user?.isGM && !targetActor.isOwner) {
    console.warn(
      "FASERIP Socket | User doesn't own target - cannot apply stat debuff"
    );
    return null;
  }

  await applyTemporaryModifier(targetActor, {
    kind: "stat",
    attribute: data.attribute as any,
    chartShift: data.chartShift,
    roundsRemaining: data.roundsRemaining,
    sourceName: data.sourcePowerName,
    sourcePowerId: data.sourcePowerId
  });

  return data;
}

async function handleApplyDamageBuff(
  data: ApplyDamageBuffData
): Promise<ApplyDamageBuffData | null> {
  let targetActor: FaseripActor | undefined;

  if (data.targetTokenId) {
    const token = canvas?.tokens?.placeables.find(
      (t: Token) => t.id === data.targetTokenId
    );
    if (token) {
      targetActor = token.actor as FaseripActor;
    }
  }

  if (!targetActor) {
    // @ts-expect-error - Foundry game.actors collection
    targetActor = game.actors?.find(
      (a: FaseripActor) => a.id === data.targetActorId
    ) as FaseripActor | undefined;
  }

  if (!targetActor) {
    console.error("FASERIP Socket | Target actor not found for damage buff");
    return null;
  }

  // @ts-expect-error - Foundry game.user global
  if (!game.user?.isGM && !targetActor.isOwner) {
    console.warn(
      "FASERIP Socket | User doesn't own target - cannot apply damage buff"
    );
    return null;
  }

  await applyTemporaryModifier(targetActor, {
    kind: "damage",
    chartShift: data.chartShift,
    roundsRemaining: data.roundsRemaining,
    sourceName: data.sourcePowerName,
    sourcePowerId: data.sourcePowerId,
    sourceWeaponId: data.sourceWeaponId,
    sourceWeaponName: data.sourceWeaponName
  });

  return data;
}

export async function requestDamageBuffApplication(
  targetActor: FaseripActor,
  data: ApplyDamageBuffData
): Promise<ApplyDamageBuffData | null> {
  if (!socket) {
    // @ts-expect-error - Foundry game.user global
    if (game.user?.isGM || targetActor.isOwner) {
      return await handleApplyDamageBuff(data);
    }
    return null;
  }

  const owner = findTokenControllers(targetActor)[0];
  if (!owner) {
    return await handleApplyDamageBuff(data);
  }

  return await socket.executeAsUser("applyDamageBuff", owner.id, data);
}

async function handleApplyStatusEffect(
  data: ApplyStatusEffectData
): Promise<ApplyStatusEffectData | null> {
  let targetActor: FaseripActor | undefined;

  if (data.targetTokenId) {
    const token = canvas?.tokens?.placeables.find(
      (t: Token) => t.id === data.targetTokenId
    );
    if (token) {
      targetActor = token.actor as FaseripActor;
    }
  }

  if (!targetActor) {
    // @ts-expect-error - Foundry game.actors collection
    targetActor = game.actors?.find(
      (a: FaseripActor) => a.id === data.targetActorId
    ) as FaseripActor | undefined;
  }

  if (!targetActor) {
    console.error("FASERIP Socket | Target actor not found for status effect");
    return null;
  }

  // @ts-expect-error - Foundry game.user global
  if (!game.user?.isGM && !targetActor.isOwner) {
    console.warn(
      "FASERIP Socket | User doesn't own target - cannot apply status effect"
    );
    return null;
  }

  await applyTemporaryModifier(targetActor, {
    kind: "status",
    chartShift: 0,
    roundsRemaining: data.roundsRemaining,
    indefinite: data.indefinite,
    statusId: data.statusId,
    sourceName: data.sourcePowerName,
    sourcePowerId: data.sourcePowerId,
    sourceWeaponId: data.sourceWeaponId,
    sourceWeaponName: data.sourceWeaponName
  });

  return data;
}

export async function requestStatusEffectApplication(
  targetActor: FaseripActor,
  data: ApplyStatusEffectData
): Promise<ApplyStatusEffectData | null> {
  if (!socket) {
    // @ts-expect-error - Foundry game.user global
    if (game.user?.isGM || targetActor.isOwner) {
      return await handleApplyStatusEffect(data);
    }
    return null;
  }

  const owner = findTokenControllers(targetActor)[0];
  if (!owner) {
    return await handleApplyStatusEffect(data);
  }

  return await socket.executeAsUser("applyStatusEffect", owner.id, data);
}

async function handleApplyDot(
  data: ApplyDotData
): Promise<ApplyDotData | null> {
  let targetActor: FaseripActor | undefined;

  if (data.targetTokenId) {
    const token = canvas?.tokens?.placeables.find(
      (t: Token) => t.id === data.targetTokenId
    );
    if (token) {
      targetActor = token.actor as FaseripActor;
    }
  }

  if (!targetActor) {
    // @ts-expect-error - Foundry game.actors collection
    targetActor = game.actors?.find(
      (a: FaseripActor) => a.id === data.targetActorId
    ) as FaseripActor | undefined;
  }

  if (!targetActor) {
    console.error("FASERIP Socket | Target actor not found for DoT");
    return null;
  }

  // @ts-expect-error - Foundry game.user global
  if (!game.user?.isGM && !targetActor.isOwner) {
    console.warn("FASERIP Socket | User doesn't own target - cannot apply DoT");
    return null;
  }

  await applyTemporaryModifier(targetActor, {
    kind: "dot",
    chartShift: 0,
    roundsRemaining: data.roundsRemaining,
    indefinite: data.indefinite,
    dotRank: data.dotRank,
    dotDamage: data.dotDamage,
    dotArmorPiercing: data.armorPiercing ?? null,
    dotCasterActorId: data.casterActorId ?? null,
    sourceName: data.sourcePowerName,
    sourcePowerId: data.sourcePowerId,
    sourceWeaponId: data.sourceWeaponId,
    sourceWeaponName: data.sourceWeaponName
  });

  return data;
}

export async function requestDotApplication(
  targetActor: FaseripActor,
  data: ApplyDotData
): Promise<ApplyDotData | null> {
  if (!socket) {
    // @ts-expect-error - Foundry game.user global
    if (game.user?.isGM || targetActor.isOwner) {
      return await handleApplyDot(data);
    }
    return null;
  }

  const owner = findTokenControllers(targetActor)[0];
  if (!owner) {
    return await handleApplyDot(data);
  }

  return await socket.executeAsUser("applyDot", owner.id, data);
}

interface RemoveDotData {
  targetActorId: string;
  targetTokenId?: string | null;
  effectId: string;
}

/**
 * Removes a DoT ActiveEffect. Unlike other temporary-modifier removal (which
 * is GM-only via EffectsTab), any connected player may request this - a DoT
 * is meant to be curable by an ally's character, not just the GM or the
 * afflicted actor's own owner. Permission is enforced by always executing the
 * actual delete on a client that does have write access to the target
 * (its owner, or the GM as fallback), never on the requesting player's own
 * client.
 *
 * Resolves the target the same way handleApplyDamage/handleApplyDot do:
 * prefer the token's synthetic actor when a token ID is given, since an
 * unlinked token's effects live on its synthetic actor, not the world/base
 * actor that game.actors.find() would return.
 */
async function handleRemoveDot(
  data: RemoveDotData
): Promise<{ removed: boolean }> {
  let targetActor: FaseripActor | undefined;

  if (data.targetTokenId) {
    const token = canvas?.tokens?.placeables.find(
      (t: Token) => t.id === data.targetTokenId
    );
    if (token) {
      targetActor = token.actor as FaseripActor;
    }
  }

  if (!targetActor) {
    // @ts-expect-error - Foundry game.actors collection
    targetActor = game.actors?.find(
      (a: FaseripActor) => a.id === data.targetActorId
    ) as FaseripActor | undefined;
  }

  if (!targetActor) {
    console.error("FASERIP Socket | Target actor not found for DoT removal");
    return { removed: false };
  }

  const effect = targetActor.effects.get(data.effectId);
  if (!effect) {
    // Already removed (e.g. round-tick expiry raced the request) - treat as success.
    return { removed: true };
  }

  await effect.delete();
  return { removed: true };
}

export async function requestDotRemoval(
  targetActor: FaseripActor,
  effectId: string
): Promise<boolean> {
  const targetTokenId: string | null = targetActor.token?.id ?? null;
  const data: RemoveDotData = {
    targetActorId: targetActor.id!,
    targetTokenId,
    effectId
  };

  if (!socket) {
    // @ts-expect-error - Foundry game.user global
    if (game.user?.isGM || targetActor.isOwner) {
      const result = await handleRemoveDot(data);
      return result.removed;
    }
    return false;
  }

  // @ts-expect-error - Foundry game.user global
  if (game.user?.isGM || targetActor.isOwner) {
    const result = await handleRemoveDot(data);
    return result.removed;
  }

  const owner = findTokenControllers(targetActor)[0];
  if (!owner) {
    // No connected owner/GM to route the delete through.
    return false;
  }

  const result = await socket.executeAsUser("removeDot", owner.id, data);
  return result?.removed ?? false;
}
