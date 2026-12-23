/**
 * Hook emission + GM relay plumbing for the integration API.
 *
 * Hooks are Foundry hooks (`Hooks.on("faserip.damageApplied", ...)`). State
 * changes are authoritative on exactly one client (the one that wrote the
 * documents), so that client fires the hook locally and tells every other
 * client to fire it too - each client sees each event exactly once, whether
 * the change was made locally or relayed through the GM.
 *
 * `faserip.preDamage` is the exception: it is a cancellable gate that only
 * runs on the client that is about to write.
 */

import { API_ERROR_CODES, ApiError } from "./errors";

export const API_HOOKS = [
  "faserip.ready",
  "faserip.preDamage",
  "faserip.damageApplied",
  "faserip.healingApplied",
  "faserip.armorChanged",
  "faserip.featResolved",
  "faserip.powerResolved",
  "faserip.statusApplied",
  "faserip.statusRemoved",
  "faserip.formChanged",
  "faserip.resourcesUpdated"
] as const;

export type ApiHookName = (typeof API_HOOKS)[number];

const HOOK_HANDLER = "faseripApiHook";
const MUTATION_HANDLER = "faseripApiMutation";

let socketRef: any = null;
let remoteExecutor:
  | ((
      callerUserId: string | null,
      authenticated: boolean,
      operation: string,
      request: any
    ) => Promise<any>)
  | null = null;

/** Called by the dispatcher so socket handlers can execute relayed mutations. */
export function setRemoteExecutor(fn: NonNullable<typeof remoteExecutor>): void {
  remoteExecutor = fn;
}

/** Wire the API into the system's socketlib socket. */
export function attachApiSocket(socket: any): void {
  socketRef = socket;
  socket.register(HOOK_HANDLER, (name: string, payload: unknown) => {
    (Hooks as any).callAll(name, payload);
  });
  // socketlib exposes the sender on `this.socketdata.userId`; when a build
  // does not, the claimed id from the payload is used and flagged as
  // unauthenticated so the executor can be stricter.
  socket.register(
    MUTATION_HANDLER,
    async function (
      this: any,
      operation: string,
      request: unknown,
      claimedUserId: string
    ) {
      const senderId: string | undefined =
        this?.socketdata?.userId ?? this?.userId;
      if (!remoteExecutor) {
        return {
          success: false,
          applied: false,
          error: {
            code: API_ERROR_CODES.NOT_READY,
            message: "The FASERIP API is not ready on the GM client."
          }
        };
      }
      return remoteExecutor(
        senderId ?? claimedUserId ?? null,
        !!senderId,
        operation,
        request
      );
    }
  );
}

export function isRelayAvailable(): boolean {
  return !!socketRef;
}

/** Run a mutation on the active GM's client (for callers who can't write the target). */
export async function relayMutationToGM(
  operation: string,
  request: unknown
): Promise<any> {
  // @ts-expect-error - Foundry game globals
  const gm = game.users?.activeGM;
  if (!socketRef || !gm) {
    throw new ApiError(
      API_ERROR_CODES.NO_ACTIVE_GM,
      !socketRef
        ? "This change must be applied by the GM, but socketlib is not available."
        : "This change must be applied by the GM, but no GM is connected."
    );
  }
  return socketRef.executeAsUser(
    MUTATION_HANDLER,
    gm.id,
    operation,
    request,
    // @ts-expect-error - Foundry game globals
    game.user.id
  );
}

/**
 * Fire a hook on this client and every other connected client.
 * Never throws - a misbehaving listener must not undo a completed change.
 */
export function emitApiHook(name: ApiHookName, payload: object): void {
  const data = { hook: name, timestamp: Date.now(), ...payload };
  try {
    (Hooks as any).callAll(name, data);
  } catch (err) {
    console.error(`FASERIP API | Listener for ${name} threw`, err);
  }
  if (socketRef) {
    try {
      const sent = socketRef.executeForOthers(HOOK_HANDLER, name, data);
      Promise.resolve(sent).catch((err: unknown) =>
        console.warn(`FASERIP API | Could not broadcast ${name}`, err)
      );
    } catch (err) {
      console.warn(`FASERIP API | Could not broadcast ${name}`, err);
    }
  }
}

/** Fire a hook on this client only (for events every client observes natively). */
export function emitLocalHook(name: ApiHookName, payload: object): void {
  try {
    (Hooks as any).callAll(name, { hook: name, timestamp: Date.now(), ...payload });
  } catch (err) {
    console.error(`FASERIP API | Listener for ${name} threw`, err);
  }
}

/**
 * Run a cancellable pre-hook on this client only. Returns false when any
 * listener returned `false`. Listeners may mutate the payload (documented
 * per hook) - the caller re-reads it afterwards.
 */
export function callPreHook(name: ApiHookName, payload: object): boolean {
  try {
    return (Hooks as any).call(name, payload) !== false;
  } catch (err) {
    console.error(`FASERIP API | Listener for ${name} threw`, err);
    return true;
  }
}
