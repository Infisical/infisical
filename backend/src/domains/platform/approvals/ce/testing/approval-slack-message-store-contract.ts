import { randomBytes, randomUUID } from "node:crypto";

import { ReadFrom } from "@app/domains/lib/data-access";

import { ApprovalSlackMessage } from "../models/approval-slack-message";
import { TApprovalSlackMessageStore } from "../services/dependencies";

export type TApprovalSlackMessageStoreHarness = {
  store: TApprovalSlackMessageStore;
  // An approval request with an approver and a Slack integration in its org, for a DM to point at.
  newApprovalRequest: () => Promise<{
    id: string;
    organizationId: string;
    userId: string;
    workflowIntegrationId: string;
  }>;
};

const primary = { readFrom: ReadFrom.Primary };

export const describeApprovalSlackMessageStoreContract = (
  name: string,
  setup: () => Promise<TApprovalSlackMessageStoreHarness>
) => {
  describe(`${name} approval slack message contract`, () => {
    const scenario = async () => {
      const harness = await setup();
      const request = await harness.newApprovalRequest();
      const send = async (slackUserId = "U1", approvalRequestId = request.id) => {
        const message = ApprovalSlackMessage.create({
          id: randomUUID(),
          orgId: request.organizationId,
          approvalRequestId,
          userId: request.userId,
          workflowIntegrationId: request.workflowIntegrationId,
          slackUserId,
          slackChannelId: `D${slackUserId}`,
          messageTs: `${Date.now()}.${randomUUID().slice(0, 6)}`,
          encryptedMessage: randomBytes(24)
        });
        await harness.store.create(message);
        return message;
      };
      return { ...harness, request, send };
    };

    test("should find a stored DM by the id its buttons carry, as it was created", async () => {
      // Setup
      const { store, send } = await scenario();
      const sent = await send();

      // Action
      const found = await store.findById(sent.id, primary);

      // Assert
      expect(found?.toJSON()).toEqual({ ...sent.toJSON(), createdAt: expect.any(Date) as Date });
      expect(found?.isSentTo("U1")).toBe(true);
      expect(found?.isSentTo("U2")).toBe(false);
    });

    test("should return null for an id no DM has", async () => {
      // Setup
      const { store } = await scenario();

      // Action
      const found = await store.findById(randomUUID(), primary);

      // Assert
      expect(found).toBeNull();
    });

    test("should list a request's DMs oldest first and only in the given org", async () => {
      // Setup
      const { store, request, send, newApprovalRequest } = await scenario();
      const first = await send("U1");
      const second = await send("U2");
      const other = await newApprovalRequest();

      // Action
      const listed = await store.listByRequestIds(
        { orgId: request.organizationId, approvalRequestIds: [request.id, other.id] },
        primary
      );
      const fromAnotherOrg = await store.listByRequestIds(
        { orgId: other.organizationId, approvalRequestIds: [request.id] },
        primary
      );

      // Assert
      expect(listed.map((message) => message.id)).toEqual([first.id, second.id]);
      expect(fromAnotherOrg).toEqual([]);
    });

    test("should list nothing for no request ids", async () => {
      // Setup
      const { store, request, send } = await scenario();
      await send();

      // Action
      const listed = await store.listByRequestIds({ orgId: request.organizationId, approvalRequestIds: [] }, primary);

      // Assert
      expect(listed).toEqual([]);
    });

    test("should delete one DM and leave the rest", async () => {
      // Setup
      const { store, request, send } = await scenario();
      const deleted = await send("U1");
      const kept = await send("U2");

      // Action
      await store.deleteById(deleted.id);

      // Assert
      expect(await store.findById(deleted.id, primary)).toBeNull();
      const listed = await store.listByRequestIds(
        { orgId: request.organizationId, approvalRequestIds: [request.id] },
        primary
      );
      expect(listed.map((message) => message.id)).toEqual([kept.id]);
    });
  });
};
