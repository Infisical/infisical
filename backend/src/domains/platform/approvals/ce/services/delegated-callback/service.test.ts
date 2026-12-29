import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, test, vi } from "vitest";

import { PermissionDeniedError } from "@app/domains/lib/errors";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";

import { DelegatedApprovalCallbackEvent, DelegatedApprovalRequestStatus } from "../../models/delegated-enums";
import { DelegatedRequestTransition } from "../../models/delegated-request-transition";
import { ApprovalRequestStatus } from "../../models/enums";
import { buildDelegatedApprovals } from "../../testing/delegated-approval-fixture";
import { InMemoryApprovalRequestStore } from "../../testing/in-memory-approval-request-store";
import { InMemoryDelegatedApprovalRequestStore } from "../../testing/in-memory-delegated-approval-request-store";
import {
  DELEGATED_APPROVAL_CALLBACK_MAX_ATTEMPTS,
  DELEGATED_APPROVAL_CALLBACK_PATH,
  DELEGATED_APPROVAL_DECISION_READ_CLAIM_TTL_MS
} from "../helpers/delegated-approval-constants";
import { buildDelegatedApprovalCallbackEventId } from "../helpers/delegated-approval-events";

vi.mock("@app/lib/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  initLogger: () => {}
}));

const NOW = new Date("2026-10-21T12:00:00.000Z");
const EXTERNAL_ID = "9d41f2a7c3b24e1088f6a05e7b1d4c93";
const EVENT = DelegatedApprovalCallbackEvent.SecretsManagementAccessRequest;

afterEach(() => {
  vi.restoreAllMocks();
});

const setup = async () => {
  const approvals = buildDelegatedApprovals({ now: () => NOW });
  const seeded = await approvals.seedScenario();
  return { ...approvals, ...seeded, service: approvals.module.delegatedApprovalCallbackService };
};

const decrypt = async (approvals: Awaited<ReturnType<typeof setup>>, cipherTextBlob: Buffer) => {
  const { decryptor } = await approvals.kms.kmsDataKeyService.createCipherPairWithDataKey({
    type: KmsDataKey.SecretManager,
    projectId: approvals.approvalRequest.projectId
  });
  return decryptor({ cipherTextBlob }).toString();
};

// Request delivered to ServiceNow as EXTERNAL_ID, plus the callback token it was sent.
const setupDelivered = async ({ callbackAttempts = 0 } = {}) => {
  const approvals = await setup();
  approvals.serviceNow.onDispatch = async () => ({ providerRequestId: EXTERNAL_ID });
  await approvals.module.delegatedApprovalDispatchConsumer.handle([
    approvals.dispatchEvent(approvals.delegatedRequest)
  ]);
  for (let attempt = 0; attempt < callbackAttempts; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- one count per attempt
    await approvals.stores.delegatedApprovalRequestStore.incrementCallbackAttempts(approvals.delegatedRequest.id);
  }
  const {
    input: {
      callback: { token }
    }
  } = approvals.serviceNow.dispatched[0];
  const callback = (overrides: Partial<{ token: string | undefined; externalId: string }> = {}) => ({
    token,
    event: EVENT,
    externalId: EXTERNAL_ID,
    ...overrides
  });
  return { ...approvals, token, callback };
};

describe("DelegatedApprovalCallbackService.getCallbackUrl", () => {
  test("builds the callback URL from SITE_URL", () => {
    expect(buildDelegatedApprovals().module.delegatedApprovalCallbackService.getCallbackUrl()).toBe(
      `https://infisical.example.com${DELEGATED_APPROVAL_CALLBACK_PATH}`
    );
  });

  test("has no callback URL without SITE_URL", () => {
    expect(
      buildDelegatedApprovals({ siteUrl: "" }).module.delegatedApprovalCallbackService.getCallbackUrl()
    ).toBeNull();
  });
});

describe("DelegatedApprovalCallbackService.getOrIssueCallbackToken", () => {
  test("issues a token once and stores it encrypted under the project key", async () => {
    // Setup
    const approvals = await setup();

    // Action
    const token = await approvals.service.getOrIssueCallbackToken({ delegatedRequest: approvals.delegatedRequest });

    // Assert
    expect(token).toMatch(/^inf_ext_/);
    const stored = (await approvals.readDelegated(approvals.delegatedRequest.id))?.encryptedCallbackToken;
    expect(stored?.toString()).not.toContain(token);
    expect(await decrypt(approvals, stored!)).toBe(token);
  });

  test("resends the token the request already holds instead of issuing another", async () => {
    // Setup
    const approvals = await setup();
    const first = await approvals.service.getOrIssueCallbackToken({ delegatedRequest: approvals.delegatedRequest });
    const issued = (await approvals.readDelegated(approvals.delegatedRequest.id))!;

    // Action
    const again = await approvals.service.getOrIssueCallbackToken({ delegatedRequest: issued });

    // Assert
    expect(again).toBe(first);
    expect((await approvals.readDelegated(approvals.delegatedRequest.id))?.encryptedCallbackToken).toEqual(
      issued.encryptedCallbackToken
    );
  });

  test("falls back to the token a concurrent attempt stored first", async () => {
    // Setup
    const approvals = await setup();
    const winner = await approvals.service.getOrIssueCallbackToken({ delegatedRequest: approvals.delegatedRequest });

    // Action
    const token = await approvals.service.getOrIssueCallbackToken({ delegatedRequest: approvals.delegatedRequest });

    // Assert
    expect(token).toBe(winner);
  });

  test("returns null when the request vanished before a token could be stored", async () => {
    // Setup
    const approvals = await setup();

    // Action
    const token = await approvals.service.getOrIssueCallbackToken({
      delegatedRequest: { ...approvals.delegatedRequest.toJSON(), id: randomUUID() }
    });

    // Assert
    expect(token).toBeNull();
  });

  test("returns null without issuing a token when the approval request is gone", async () => {
    // Setup
    const approvals = await setup();

    // Action
    const token = await approvals.service.getOrIssueCallbackToken({
      delegatedRequest: { ...approvals.delegatedRequest.toJSON(), requestId: randomUUID() }
    });

    // Assert
    expect(token).toBeNull();
    expect((await approvals.readDelegated(approvals.delegatedRequest.id))?.encryptedCallbackToken).toBeNull();
  });
});

describe("DelegatedApprovalCallbackService.handleCallback", () => {
  test("refuses an external ID no request has with the same 403 as any other refusal", async () => {
    // Setup
    const approvals = await setupDelivered();

    // Action
    const handling = approvals.service.handleCallback(approvals.callback({ externalId: "unknown-record" }));

    // Assert
    await expect(handling).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(approvals.events.emitted.filter((event) => event.type === EVENT)).toHaveLength(0);
  });

  test.each([
    ["missing", undefined],
    ["unprefixed", "stored-token"],
    ["mismatched", "inf_ext_other-token"]
  ])("rejects a %s token without counting it, even when it would pass the limit", async (_label, token) => {
    // Setup
    const approvals = await setupDelivered({ callbackAttempts: DELEGATED_APPROVAL_CALLBACK_MAX_ATTEMPTS });

    // Action
    const handling = approvals.service.handleCallback(approvals.callback({ token }));

    // Assert
    await expect(handling).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toMatchObject({
      status: DelegatedApprovalRequestStatus.WaitingApproval,
      callbackAttempts: DELEGATED_APPROVAL_CALLBACK_MAX_ATTEMPTS,
      decisionReadRequestedAt: null
    });
    expect((await approvals.readApproval(approvals.approvalRequest.id))?.status).toBe(ApprovalRequestStatus.Pending);
    expect(approvals.events.emitted.filter((event) => event.type === EVENT)).toHaveLength(0);
  });

  test("locks the approval request, then claims the read-back, then counts it", async () => {
    // Setup
    const approvals = await setupDelivered();
    const lock = vi.spyOn(InMemoryApprovalRequestStore.prototype, "findByIdForUpdate");
    const claim = vi.spyOn(InMemoryDelegatedApprovalRequestStore.prototype, "claimDecisionRead");
    const count = vi.spyOn(InMemoryDelegatedApprovalRequestStore.prototype, "incrementCallbackAttempts");

    // Action
    await approvals.service.handleCallback(approvals.callback());

    // Assert
    expect(lock).toHaveBeenCalledWith(approvals.approvalRequest.id);
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(claim.mock.invocationCallOrder[0]);
    expect(claim.mock.invocationCallOrder[0]).toBeLessThan(count.mock.invocationCallOrder[0]);
    expect(claim).toHaveBeenCalledWith(approvals.delegatedRequest.id, {
      staleBefore: new Date(NOW.getTime() - DELEGATED_APPROVAL_DECISION_READ_CLAIM_TTL_MS),
      now: NOW
    });
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toMatchObject({
      callbackAttempts: 1,
      decisionReadRequestedAt: NOW
    });
  });

  test("emits an outbox event keyed on the delegated request, in the claim's transaction", async () => {
    // Setup
    const approvals = await setupDelivered();
    const emittedBefore = approvals.events.emittedInTransaction.length;

    // Action
    const result = await approvals.service.handleCallback(approvals.callback());

    // Assert
    expect(result).toEqual({ delegatedRequestId: approvals.delegatedRequest.id });
    expect(approvals.events.emittedInTransaction.slice(emittedBefore).map(({ events }) => events)).toEqual([
      [
        {
          id: buildDelegatedApprovalCallbackEventId({ delegatedRequestId: approvals.delegatedRequest.id, attempts: 1 }),
          type: EVENT,
          data: {
            delegatedRequestId: approvals.delegatedRequest.id,
            approvalRequestId: approvals.approvalRequest.id,
            orgId: approvals.approvalRequest.organizationId,
            event: EVENT,
            externalId: EXTERNAL_ID
          }
        }
      ]
    ]);
  });

  test("rejects a request that is not awaiting a decision without counting it", async () => {
    // Setup
    const approvals = await setupDelivered();
    await approvals.stores.delegatedApprovalRequestStore.apply(
      approvals.delegatedRequest.id,
      DelegatedRequestTransition.decide(true)
    );

    // Action
    const handling = approvals.service.handleCallback(approvals.callback());

    // Assert
    await expect(handling).rejects.toBeInstanceOf(PermissionDeniedError);
    expect((await approvals.readDelegated(approvals.delegatedRequest.id))?.callbackAttempts).toBe(0);
    expect(approvals.events.emitted.filter((event) => event.type === EVENT)).toHaveLength(0);
  });

  test("still accepts the callback at the limit", async () => {
    // Setup
    const approvals = await setupDelivered({ callbackAttempts: DELEGATED_APPROVAL_CALLBACK_MAX_ATTEMPTS - 1 });

    // Action
    const result = await approvals.service.handleCallback(approvals.callback());

    // Assert
    expect(result).toEqual({ delegatedRequestId: approvals.delegatedRequest.id });
    expect(approvals.events.emitted.filter((event) => event.type === EVENT)).toHaveLength(1);
  });

  test("fails the request and cancels its approval request on the callback past the limit", async () => {
    // Setup
    const approvals = await setupDelivered({ callbackAttempts: DELEGATED_APPROVAL_CALLBACK_MAX_ATTEMPTS });

    // Action
    const handling = approvals.service.handleCallback(approvals.callback());

    // Assert
    await expect(handling).rejects.toBeInstanceOf(PermissionDeniedError);
    const stored = await approvals.readDelegated(approvals.delegatedRequest.id);
    expect(stored?.status).toBe(DelegatedApprovalRequestStatus.Failed);
    expect(stored?.details.statusReason).toContain(`more than ${DELEGATED_APPROVAL_CALLBACK_MAX_ATTEMPTS} times`);
    expect((await approvals.readApproval(approvals.approvalRequest.id))?.status).toBe(ApprovalRequestStatus.Cancelled);
    expect(approvals.events.emitted.filter((event) => event.type === EVENT)).toHaveLength(0);
  });

  test("fails the delegated request even when its approval request is no longer pending", async () => {
    // Setup
    const approvals = await setupDelivered({ callbackAttempts: DELEGATED_APPROVAL_CALLBACK_MAX_ATTEMPTS });
    await approvals.lifecycle.cancelPendingRequest(approvals.approvalRequest.id);

    // Action
    const handling = approvals.service.handleCallback(approvals.callback());

    // Assert
    await expect(handling).rejects.toBeInstanceOf(PermissionDeniedError);
    expect((await approvals.readDelegated(approvals.delegatedRequest.id))?.status).toBe(
      DelegatedApprovalRequestStatus.Failed
    );
  });

  test("accepts a repeat without emitting or counting while another read-back holds the claim", async () => {
    // Setup
    const approvals = await setupDelivered();
    await approvals.service.handleCallback(approvals.callback());

    // Action
    const repeat = await approvals.service.handleCallback(approvals.callback());

    // Assert
    expect(repeat).toEqual({ delegatedRequestId: approvals.delegatedRequest.id });
    expect(approvals.events.emitted.filter((event) => event.type === EVENT)).toHaveLength(1);
    expect((await approvals.readDelegated(approvals.delegatedRequest.id))?.callbackAttempts).toBe(1);
  });

  test("does not count a repeat while another read-back holds the claim, even at the limit", async () => {
    // Setup
    const approvals = await setupDelivered({ callbackAttempts: DELEGATED_APPROVAL_CALLBACK_MAX_ATTEMPTS });
    await approvals.stores.delegatedApprovalRequestStore.claimDecisionRead(approvals.delegatedRequest.id, {
      staleBefore: new Date(NOW.getTime() - DELEGATED_APPROVAL_DECISION_READ_CLAIM_TTL_MS),
      now: NOW
    });

    // Action
    const result = await approvals.service.handleCallback(approvals.callback());

    // Assert
    expect(result).toEqual({ delegatedRequestId: approvals.delegatedRequest.id });
    expect(await approvals.readDelegated(approvals.delegatedRequest.id)).toMatchObject({
      status: DelegatedApprovalRequestStatus.WaitingApproval,
      callbackAttempts: DELEGATED_APPROVAL_CALLBACK_MAX_ATTEMPTS
    });
    expect((await approvals.readApproval(approvals.approvalRequest.id))?.status).toBe(ApprovalRequestStatus.Pending);
  });

  test("rejects a callback whose request stopped awaiting a decision before the claim", async () => {
    // Setup
    const approvals = await setupDelivered();
    const waiting = await approvals.stores.delegatedApprovalRequestStore.findByProviderRequestId(EXTERNAL_ID);
    await approvals.stores.delegatedApprovalRequestStore.apply(
      approvals.delegatedRequest.id,
      DelegatedRequestTransition.decide(true)
    );
    vi.spyOn(approvals.stores.delegatedApprovalRequestStore, "findByProviderRequestId").mockResolvedValueOnce(waiting);

    // Action
    const handling = approvals.service.handleCallback(approvals.callback());

    // Assert
    await expect(handling).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(approvals.events.emitted.filter((event) => event.type === EVENT)).toHaveLength(0);
  });
});
