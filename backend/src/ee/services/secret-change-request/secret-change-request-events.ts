import crypto from "node:crypto";

import { Knex } from "knex";
import { z } from "zod";

import { TEventEmitter } from "@app/lib/knex/event-emitter";

export const SECRET_CHANGE_REQUEST_AUTO_APPROVAL_REQUESTED_EVENT = "secret-change.request.auto-approval-requested";

export const SecretChangeRequestAutoApprovalRequestedPayloadSchema = z.object({
  approvalRequestId: z.string().uuid()
});

export type TSecretChangeRequestAutoApprovalRequestedPayload = z.infer<
  typeof SecretChangeRequestAutoApprovalRequestedPayloadSchema
>;

export const emitSecretChangeRequestAutoApprovalRequested = (
  eventEmitter: TEventEmitter,
  data: TSecretChangeRequestAutoApprovalRequestedPayload,
  tx?: Knex
): Promise<void> =>
  eventEmitter.emit([{ id: crypto.randomUUID(), type: SECRET_CHANGE_REQUEST_AUTO_APPROVAL_REQUESTED_EVENT, data }], tx);
