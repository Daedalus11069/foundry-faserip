import type { FaseripActor } from "../documents";
import type { AccessPolicy } from "./access";
import type { ApiErrorInfo } from "./errors";

/** What every API result carries. */
export interface ApiResultBase {
  /** The request was valid and completed. */
  success: boolean;
  /**
   * This call changed state. False for failures, for no-op requests, and for
   * duplicates (a repeated requestId returns the first result with
   * `applied: false, duplicate: true`).
   */
  applied: boolean;
  error: ApiErrorInfo | null;
  requestId?: string | null;
  duplicate?: boolean;
}

export type MutationResult = ApiResultBase & Record<string, any>;

export interface MutationContext {
  target: FaseripActor;
  source: FaseripActor | null;
  /** The user on whose authority the change is made. */
  userId: string;
}

export interface MutationHandler {
  policy: AccessPolicy;
  /** Request field holding the actor the change is applied to. */
  targetField: "targetUuid" | "actorUuid";
  run(ctx: MutationContext, request: Record<string, any>): Promise<MutationResult>;
}
