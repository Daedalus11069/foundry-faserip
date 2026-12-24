/**
 * Who may use the GM relay. Kept free of Foundry-document imports so the same
 * rules can be exercised outside Foundry (tests/api/core.test.ts).
 */

import { API_ERROR_CODES, ApiError } from "./errors";

/**
 * Vet the sender of a relayed request on the GM's client and return it.
 * Throws NOT_AUTHORIZED unless the host is a GM client and the sender is a
 * real, currently-connected, non-GM user.
 */
export function vetRelaySender(senderId: string): any {
  // @ts-expect-error - Foundry game globals
  if (!game.user?.isGM) {
    throw new ApiError(
      API_ERROR_CODES.NOT_AUTHORIZED,
      "Relayed API requests may only be executed by a GM client."
    );
  }
  // @ts-expect-error - Foundry game globals
  const sender = game.users?.get(senderId);
  if (!sender) {
    throw new ApiError(
      API_ERROR_CODES.NOT_AUTHORIZED,
      "The requesting user does not exist.",
      { userId: senderId }
    );
  }
  // Only users who are connected right now can be asking for something.
  if (!sender.active) {
    throw new ApiError(
      API_ERROR_CODES.NOT_AUTHORIZED,
      "The requesting user is not connected.",
      { userId: senderId }
    );
  }
  // A GM can always write directly, so a GM never needs the relay. Refusing
  // here means a forged GM identity cannot be used to gain GM powers.
  if (sender.isGM) {
    throw new ApiError(
      API_ERROR_CODES.NOT_AUTHORIZED,
      "GM users do not use the relay; request refused.",
      { userId: senderId }
    );
  }
  return sender;
}
