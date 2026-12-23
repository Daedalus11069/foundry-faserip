/**
 * Actor resolution and authorization for the integration API.
 *
 * Policy (enforced on the client that performs the write - the caller's own
 * client for local changes, the GM's client for relayed ones):
 *
 *  - GMs may do anything.
 *  - A player may read anything they can see, and roll FEATs / powers / attacks
 *    only for actors they own.
 *  - A player may change an actor they own.
 *  - A player may also apply *hostile or beneficial effects to others* -
 *    damage, healing, armor changes, statuses and rank modifiers - provided
 *    they name a `sourceUuid` for an actor they own (the acting character).
 *    This mirrors native combat, where an attacker's client asks the GM to
 *    apply damage to a defender it does not own.
 *  - Rewriting bookkeeping (action counters, removing someone else's
 *    effects) needs ownership of the target.
 */

import { API_ERROR_CODES, ApiError } from "./errors";
import type { FaseripActor } from "../documents";
import { is_actor_type } from "../documents";

/** How a mutating operation is authorised. */
export type AccessPolicy =
  /** Target ownership (or GM) required. */
  | "owner"
  /** Target ownership, OR ownership of the named sourceUuid actor. */
  | "owner-or-source";

function getUser(userId?: string | null): any {
  // @ts-expect-error - Foundry game globals
  return userId ? game.users?.get(userId) : game.user;
}

/** Resolve a UUID (actor, token or embedded document) to a FASERIP actor. */
export async function resolveActor(
  uuid: unknown,
  field: string = "actorUuid"
): Promise<FaseripActor> {
  if (typeof uuid !== "string" || !uuid.trim()) {
    throw new ApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      `${field} is required and must be a document UUID string.`,
      { field }
    );
  }
  let doc: any = null;
  try {
    doc = await fromUuid(uuid as any);
  } catch {
    doc = null;
  }
  let actor: any = null;
  switch (doc?.documentName) {
    case "Actor":
      actor = doc;
      break;
    case "Token":
      actor = doc.actor;
      break;
    case "Item":
    case "ActiveEffect":
      actor = doc.parent?.documentName === "Actor" ? doc.parent : null;
      break;
  }
  if (!actor) {
    throw new ApiError(
      API_ERROR_CODES.ACTOR_NOT_FOUND,
      `${field} "${uuid}" did not resolve to an actor.`,
      { field, uuid }
    );
  }
  if (!is_actor_type(actor.type)) {
    throw new ApiError(
      API_ERROR_CODES.ACTOR_NOT_FOUND,
      `${field} "${uuid}" is a "${actor.type}" actor, not a FASERIP character.`,
      { field, uuid, actorType: actor.type }
    );
  }
  return actor as FaseripActor;
}

/** Resolve an optional actor UUID; undefined/null/"" mean "none". */
export async function resolveOptionalActor(
  uuid: unknown,
  field: string
): Promise<FaseripActor | null> {
  if (uuid === undefined || uuid === null || uuid === "") return null;
  return resolveActor(uuid, field);
}

export function userOwns(user: any, actor: any): boolean {
  if (!user || !actor) return false;
  if (user.isGM) return true;
  return !!actor.testUserPermission?.(user, "OWNER");
}

/**
 * Throw NOT_AUTHORIZED unless `userId` (default: the current user) may perform
 * a mutation under `policy` on `target`.
 */
export function assertCanMutate(
  operation: string,
  policy: AccessPolicy,
  target: FaseripActor,
  source: FaseripActor | null,
  userId?: string | null
): void {
  const user = getUser(userId);
  if (!user) {
    throw new ApiError(
      API_ERROR_CODES.NOT_AUTHORIZED,
      "The requesting user could not be identified.",
      { operation, userId: userId ?? null }
    );
  }
  if (userOwns(user, target)) return;
  if (policy === "owner-or-source" && source && userOwns(user, source)) return;
  throw new ApiError(
    API_ERROR_CODES.NOT_AUTHORIZED,
    policy === "owner-or-source"
      ? `${user.name} does not own ${target.name}, and did not name a sourceUuid for an actor they own.`
      : `${user.name} does not own ${target.name}.`,
    {
      operation,
      userId: user.id,
      targetUuid: target.uuid,
      sourceUuid: source?.uuid ?? null
    }
  );
}

/** Throw NOT_AUTHORIZED unless the current user owns (or is GM for) `actor`. */
export function assertOwnsForRoll(operation: string, actor: FaseripActor): void {
  // @ts-expect-error - Foundry game globals
  const user = game.user;
  if (!userOwns(user, actor)) {
    throw new ApiError(
      API_ERROR_CODES.NOT_AUTHORIZED,
      `${user?.name ?? "This user"} does not own ${actor.name} and cannot roll for them.`,
      { operation, actorUuid: actor.uuid }
    );
  }
}

/**
 * Whether the current user can write to `actor` right now without help from
 * the GM. Used to choose between local execution and the GM relay.
 */
export function canWriteDirectly(actor: FaseripActor): boolean {
  // @ts-expect-error - Foundry game globals
  return userOwns(game.user, actor);
}
