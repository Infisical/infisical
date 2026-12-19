import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import type { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { logger } from "@app/lib/logger";

import { TDelegatedApprovalRequestRecord } from "../../models/delegated-approval-request";
import { DelegatedApprovalCallbackEvent } from "../../models/delegated-enums";
import { TApprovalsStores } from "../dependencies";
import { TApprovalsPoolStores } from "../helpers/approval-context";
import { failDelegatedApprovalRequest } from "../helpers/delegated-approval";
import {
  DELEGATED_APPROVAL_CALLBACK_ATTEMPTS_EXHAUSTED_REASON,
  DELEGATED_APPROVAL_CALLBACK_MAX_ATTEMPTS,
  DELEGATED_APPROVAL_CALLBACK_PATH,
  DELEGATED_APPROVAL_CALLBACK_TOKEN_PREFIX,
  DELEGATED_APPROVAL_DECISION_READ_CLAIM_TTL_MS
} from "../helpers/delegated-approval-constants";
import {
  buildDelegatedApprovalCallbackEventId,
  TDelegatedApprovalCallbackEventPayload
} from "../helpers/delegated-approval-events";
import { generateCallbackToken, isTokenMatch, rejectApprovalCallback } from "../helpers/delegated-callback-tokens";
import type { TApprovalLifecycleService } from "../lifecycle/service";

export type THandleDelegatedApprovalCallbackInput = {
  token: string | undefined;
  event: DelegatedApprovalCallbackEvent;
  externalId: string;
};

export type TDelegatedApprovalCallbackService = {
  // Where the delegated approval system calls Infisical back. Null without SITE_URL.
  getCallbackUrl(): string | null;
  // The request's one callback token, issued on first use and stored encrypted under the SecretManager key of the
  // request's project, so every resend sends the same value. Null when the approval request is gone.
  getOrIssueCallbackToken(input: {
    delegatedRequest: Pick<TDelegatedApprovalRequestRecord, "id" | "requestId" | "encryptedCallbackToken">;
  }): Promise<string | null>;
  // Accepts a decision notification and starts the read-back of the decision. Every refusal is the same 403.
  handleCallback(input: THandleDelegatedApprovalCallbackInput): Promise<{ delegatedRequestId: string }>;
};

export class DelegatedApprovalCallbackService implements TDelegatedApprovalCallbackService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TApprovalsStores>,
    private readonly stores: TApprovalsPoolStores,
    private readonly approvalLifecycleService: Pick<TApprovalLifecycleService, "within">,
    private readonly kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">,
    private readonly eventEmitterService: Pick<TEventEmitterService, "within">,
    private readonly siteUrl: string | undefined,
    private readonly now: () => Date
  ) {}

  getCallbackUrl() {
    return this.siteUrl ? `${this.siteUrl}${DELEGATED_APPROVAL_CALLBACK_PATH}` : null;
  }

  async getOrIssueCallbackToken({
    delegatedRequest
  }: {
    delegatedRequest: Pick<TDelegatedApprovalRequestRecord, "id" | "requestId" | "encryptedCallbackToken">;
  }) {
    const approvalRequest = await this.stores.approvalRequestStore.findById(delegatedRequest.requestId, {
      readFrom: ReadFrom.Primary
    });
    if (!approvalRequest) return null;

    const { encryptor, decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: approvalRequest.toJSON().projectId
    });

    if (delegatedRequest.encryptedCallbackToken) {
      return decryptor({ cipherTextBlob: delegatedRequest.encryptedCallbackToken }).toString();
    }

    const token = generateCallbackToken();
    const encryptedCallbackToken = encryptor({ plainText: Buffer.from(token) }).cipherTextBlob;
    const issued = await this.stores.delegatedApprovalRequestStore.issueCallbackToken(
      delegatedRequest.id,
      encryptedCallbackToken
    );
    if (issued) return token;

    const current = await this.stores.delegatedApprovalRequestStore.findById(delegatedRequest.id, {
      readFrom: ReadFrom.Primary
    });
    if (!current?.encryptedCallbackToken) return null;

    return decryptor({ cipherTextBlob: current.encryptedCallbackToken }).toString();
  }

  async handleCallback({ token, event, externalId }: THandleDelegatedApprovalCallbackInput) {
    const found = await this.stores.delegatedApprovalRequestStore.findByProviderRequestId(externalId, {
      readFrom: ReadFrom.Primary
    });
    if (!found) {
      throw rejectApprovalCallback("no request matches the external ID", { externalId });
    }
    const { request: delegatedRequest, organizationId, projectId } = found;

    const logContext = { delegatedRequestId: delegatedRequest.id, externalId };

    if (!token || !token.startsWith(DELEGATED_APPROVAL_CALLBACK_TOKEN_PREFIX)) {
      throw rejectApprovalCallback("missing or malformed token", logContext);
    }
    if (!delegatedRequest.encryptedCallbackToken) {
      throw rejectApprovalCallback("request has no callback token", logContext);
    }

    const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });
    const storedToken = decryptor({ cipherTextBlob: delegatedRequest.encryptedCallbackToken }).toString();
    if (!isTokenMatch(token, storedToken)) {
      throw rejectApprovalCallback("token mismatch", logContext);
    }

    if (!delegatedRequest.isWaitingApproval) {
      throw rejectApprovalCallback("request is not awaiting a decision", {
        ...logContext,
        status: delegatedRequest.status
      });
    }

    const payload: TDelegatedApprovalCallbackEventPayload = {
      delegatedRequestId: delegatedRequest.id,
      approvalRequestId: delegatedRequest.requestId,
      orgId: organizationId,
      event,
      externalId
    };
    // A read-back already in flight will see the decision this callback announces, so a repeat only
    // starts another once that one has had time to finish.
    const outcome = await this.transactionRunner.run(async ({ stores, tx }) => {
      await this.approvalLifecycleService.within(tx).lockRequest(delegatedRequest.requestId);
      const now = this.now();
      const claimed = await stores.delegatedApprovalRequestStore.claimDecisionRead(delegatedRequest.id, {
        staleBefore: new Date(now.getTime() - DELEGATED_APPROVAL_DECISION_READ_CLAIM_TTL_MS),
        now
      });
      if (!claimed) {
        const current = await stores.delegatedApprovalRequestStore.findById(delegatedRequest.id);
        if (!current?.isWaitingApproval) return { status: "closed" } as const;
        return { status: "deduplicated", attempts: current.callbackAttempts } as const;
      }

      const counted = await stores.delegatedApprovalRequestStore.countCallbackAttempt(delegatedRequest.id);
      const attempts = counted?.callbackAttempts ?? claimed.callbackAttempts + 1;
      if (attempts > DELEGATED_APPROVAL_CALLBACK_MAX_ATTEMPTS) {
        await failDelegatedApprovalRequest(this.transactionRunner.within(tx), this.approvalLifecycleService, {
          id: delegatedRequest.id,
          requestId: delegatedRequest.requestId,
          reason: DELEGATED_APPROVAL_CALLBACK_ATTEMPTS_EXHAUSTED_REASON
        });
        return { status: "exhausted", attempts } as const;
      }

      await this.eventEmitterService.within(tx).emit([
        {
          id: buildDelegatedApprovalCallbackEventId({ delegatedRequestId: delegatedRequest.id, attempts }),
          type: event,
          data: payload
        }
      ]);
      return { status: "accepted", attempts } as const;
    });

    if (outcome.status === "closed") {
      throw rejectApprovalCallback("request is not awaiting a decision", logContext);
    }
    if (outcome.status === "exhausted") {
      throw rejectApprovalCallback("callback attempts exhausted", {
        ...logContext,
        attempts: String(outcome.attempts)
      });
    }

    logger.info(
      `Delegated approval callback ${outcome.status} [delegatedRequestId=${delegatedRequest.id}] [approvalRequestId=${delegatedRequest.requestId}] [event=${event}] [callbackAttempts=${outcome.attempts}]`
    );

    return { delegatedRequestId: delegatedRequest.id };
  }
}
