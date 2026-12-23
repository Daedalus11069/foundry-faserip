/**
 * Native change watchers: `faserip.resourcesUpdated` and `faserip.formChanged`.
 *
 * Unlike the combat hooks (which fire where a change is *made* and are then
 * broadcast), these observe Foundry's own update hooks, which already fire on
 * every client - so they fire locally only. That also means they report
 * changes made through the character sheet, token HUD or any other module,
 * not just through this API.
 *
 * Each client remembers the last resource snapshot it saw per actor, so the
 * payload can carry before/after even for changes made on another client.
 * Bursts of updates to one actor (an armor Item write followed by the actor
 * write of the same attack) are coalesced into a single event.
 */

import { emitLocalHook } from "./hooks";
import { snapshotResources, type ResourceSnapshot } from "./state";
import { is_actor_type } from "../documents";

const last = new Map<string, ResourceSnapshot>();
const pending = new Map<string, any>();

const KEYS: (keyof ResourceSnapshot)[] = [
  "health",
  "healthMax",
  "armor",
  "armorMax",
  "karma",
  "mentalPoints",
  "formId"
];

function seed(actor: any): void {
  if (!actor || !is_actor_type(actor.type)) return;
  last.set(actor.uuid, snapshotResources(actor));
}

function check(actor: any): void {
  if (!actor || !is_actor_type(actor.type)) return;
  const before = last.get(actor.uuid) ?? null;
  const after = snapshotResources(actor);
  last.set(actor.uuid, after);
  if (!before) return;

  const changed = KEYS.filter(k => before[k] !== after[k]);
  if (!changed.length) return;

  if (before.formId !== after.formId) {
    const forms: any[] = (actor.system as any).forms ?? [];
    emitLocalHook("faserip.formChanged", {
      actorUuid: actor.uuid,
      before: {
        formId: before.formId,
        name: forms.find(f => f.id === before.formId)?.name ?? null
      },
      after: {
        formId: after.formId,
        name: forms.find(f => f.id === after.formId)?.name ?? null
      },
      resources: { before, after }
    });
  }
  emitLocalHook("faserip.resourcesUpdated", {
    actorUuid: actor.uuid,
    before,
    after,
    changed
  });
}

/** Coalesce several triggers for one actor into one check on the next tick. */
function schedule(actor: any): void {
  if (!actor || !is_actor_type(actor.type)) return;
  // Make sure we have a baseline before the first change is applied
  if (!last.has(actor.uuid)) seed(actor);
  if (pending.has(actor.uuid)) return;
  pending.set(actor.uuid, actor);
  setTimeout(() => {
    pending.delete(actor.uuid);
    try {
      check(actor);
    } catch (err) {
      console.error("FASERIP API | resource watcher failed", err);
    }
  }, 0);
}

export function registerWatchers(): void {
  for (const actor of (game as any).actors ?? []) seed(actor);
  for (const token of (canvas as any)?.tokens?.placeables ?? []) seed(token.actor);

  // The pre- hooks run only on the originating client, before the change
  // lands: use them to guarantee a baseline exists for actors we haven't seen.
  (Hooks as any).on("preUpdateActor", (actor: any) => {
    if (!last.has(actor.uuid)) seed(actor);
  });
  (Hooks as any).on("preUpdateItem", (item: any) => {
    if (item.parent && !last.has(item.parent.uuid)) seed(item.parent);
  });

  (Hooks as any).on("updateActor", (actor: any) => schedule(actor));
  for (const hook of ["updateItem", "createItem", "deleteItem"]) {
    (Hooks as any).on(hook, (item: any) => {
      if (item.type === "armor" && item.parent) schedule(item.parent);
    });
  }
  (Hooks as any).on("createToken", (token: any) => seed(token.actor));
  (Hooks as any).on("canvasReady", () => {
    for (const token of (canvas as any)?.tokens?.placeables ?? []) seed(token.actor);
  });
}
