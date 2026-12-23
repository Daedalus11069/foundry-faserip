/**
 * Mutation dispatcher: authorisation, GM relay and duplicate protection.
 *
 * invokeMutation(op, request) is the one entry point every mutating API call
 * goes through:
 *
 *   1. validate the request and resolve the actors,
 *   2. check the calling user is allowed (see access.ts for the policy),
 *   3. if the caller can write the target, run it here; otherwise relay it to
 *      the active GM, whose client re-validates the *sender* and runs it,
 *   4. either way, run it at most once per requestId (idempotency.ts).
 *
 * It never throws: failures come back as `{ success: false, error: {...} }`.
 */

import { API_ERROR_CODES, ApiError, toErrorInfo } from "./errors";
import {
  assertCanMutate,
  canWriteDirectly,
  resolveActor,
  resolveOptionalActor
} from "./access";
import { relayMutationToGM, setRemoteExecutor } from "./hooks";
import { runOnce } from "./idempotency";
import type { MutationHandler, MutationResult } from "./mutation-types";
import { requireObject } from "./validate";
import { applyDamage, applyHealing, modifyArmor } from "./combat";
import {
  applyRankModifier,
  applyStatus,
  removeRankModifier,
  removeStatus,
  setActionCounters
} from "./effects";

export const MUTATIONS: Record<string, MutationHandler> = {
  applyDamage,
  applyHealing,
  modifyArmor,
  applyStatus,
  removeStatus,
  applyRankModifier,
  removeRankModifier,
  setActionCounters
};

/** Build the structured failure result for anything thrown. */
export function failure(err: unknown, request?: any): MutationResult {
  const error = toErrorInfo(err);
  return {
    success: false,
    applied: false,
    error,
    requestId:
      request && typeof request.requestId === "string" ? request.requestId : null,
    cancelled:
      error.code === API_ERROR_CODES.ROLL_CANCELLED ||
      error.code === API_ERROR_CODES.CANCELLED
  };
}

async function runHere(
  operation: string,
  handler: MutationHandler,
  request: Record<string, any>,
  userId: string
): Promise<MutationResult> {
  const target = await resolveActor(
    request[handler.targetField],
    handler.targetField
  );
  const source = await resolveOptionalActor(request.sourceUuid, "sourceUuid");
  assertCanMutate(operation, handler.policy, target, source, userId);
  return runOnce(operation, request, () =>
    handler.run({ target, source, userId }, request)
  );
}

function handlerFor(operation: string): MutationHandler {
  const handler = MUTATIONS[operation];
  if (!handler) {
    throw new ApiError(
      API_ERROR_CODES.NOT_SUPPORTED,
      `Unknown API operation "${operation}".`,
      { operation }
    );
  }
  return handler;
}

/** Run a mutation as the current user, relaying to the GM when needed. */
export async function invokeMutation(
  operation: string,
  rawRequest: unknown
): Promise<MutationResult> {
  try {
    const request = requireObject(rawRequest);
    const handler = handlerFor(operation);
    const target = await resolveActor(
      request[handler.targetField],
      handler.targetField
    );
    const source = await resolveOptionalActor(request.sourceUuid, "sourceUuid");
    // Fail fast on this client - the GM re-checks the sender independently
    assertCanMutate(operation, handler.policy, target, source);

    // @ts-expect-error - Foundry game globals
    const userId: string = game.user.id;
    if (canWriteDirectly(target)) {
      return await runHere(operation, handler, request, userId);
    }
    // JSON round-trip: the request must survive the socket unchanged
    const plain = JSON.parse(JSON.stringify(request));
    return await relayMutationToGM(operation, plain);
  } catch (err) {
    return failure(err, rawRequest);
  }
}

/** Installed once so relayed requests run on the GM's client. */
export function installRemoteExecutor(): void {
  setRemoteExecutor(
    async (callerUserId, authenticated, operation, request) => {
      try {
        // @ts-expect-error - Foundry game globals
        if (!game.user?.isGM) {
          throw new ApiError(
            API_ERROR_CODES.NOT_AUTHORIZED,
            "Relayed API requests may only be executed by a GM client."
          );
        }
        if (!callerUserId) {
          throw new ApiError(
            API_ERROR_CODES.NOT_AUTHORIZED,
            "The requesting user could not be identified."
          );
        }
        if (!authenticated) {
          console.warn(
            "FASERIP API | socketlib did not report the sender of a relayed request; " +
              "trusting the user id in the payload."
          );
        }
        const handler = handlerFor(operation);
        return await runHere(
          operation,
          handler,
          requireObject(request),
          callerUserId
        );
      } catch (err) {
        return failure(err, request);
      }
    }
  );
}
