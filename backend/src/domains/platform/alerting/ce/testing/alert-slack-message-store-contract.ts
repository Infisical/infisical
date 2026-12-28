import { randomBytes, randomUUID } from "node:crypto";

import { AlertSlackMessage } from "../models/alert-slack-message";
import { TAlertSlackMessageStore } from "../services/dependencies";

export type TAlertSlackMessageStoreHarness = {
  store: TAlertSlackMessageStore;
  newOrgId: () => Promise<string>;
  newWorkflowIntegrationId: (orgId: string) => Promise<string>;
  newProjectId: (orgId: string) => Promise<string>;
  newAlert: (orgId: string, input?: { enabled?: boolean }) => Promise<string>;
  newChannel: (
    orgId: string,
    input?: { enabled?: boolean; encryptedConfig?: Buffer; projectId?: string | null }
  ) => Promise<string>;
  addMembership: (alertId: string, channelId: string) => Promise<void>;
  removeMembership: (alertId: string, channelId: string) => Promise<void>;
  // The store never writes createdAt, so a case that needs an older message moves it here.
  backdate: (messageId: string, createdAt: Date) => Promise<void>;
};

type TSetup = () => Promise<TAlertSlackMessageStoreHarness>;

const HOUR_MS = 60 * 60 * 1000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS);
const RESOURCE_TYPE = "pam.access-request";

export const describeAlertSlackMessageStoreContract = (name: string, setup: TSetup) => {
  describe(`${name} alert slack message contract`, () => {
    const scenario = async (input: { alertEnabled?: boolean; channelEnabled?: boolean; member?: boolean } = {}) => {
      const harness = await setup();
      const orgId = await harness.newOrgId();
      const workflowIntegrationId = await harness.newWorkflowIntegrationId(orgId);
      const alertId = await harness.newAlert(orgId, { enabled: input.alertEnabled });
      const encryptedConfig = randomBytes(16);
      const projectId = await harness.newProjectId(orgId);
      const channelId = await harness.newChannel(orgId, { enabled: input.channelEnabled, encryptedConfig, projectId });
      if (input.member ?? true) await harness.addMembership(alertId, channelId);
      const post = async (targetId: string, overrides: { alertId?: string; channelId?: string } = {}) => {
        const message = AlertSlackMessage.create({
          orgId,
          alertId: overrides.alertId ?? alertId,
          alertChannelId: overrides.channelId ?? channelId,
          workflowIntegrationId,
          slackChannelId: "C123",
          messageTs: `${Date.now()}.${randomUUID().slice(0, 6)}`,
          resourceType: RESOURCE_TYPE,
          targetId,
          encryptedMessage: randomBytes(24)
        });
        await harness.store.create(message);
        return message;
      };
      const list = (targetIds: string[]) =>
        harness.store.listByTargets({ orgId, resourceType: RESOURCE_TYPE, targetIds });
      return { harness, orgId, alertId, channelId, encryptedConfig, projectId, post, list, workflowIntegrationId };
    };

    test("should return a stored message as it was created, with its source", async () => {
      // Setup
      const { post, list, encryptedConfig, projectId } = await scenario();
      const message = await post("t1");

      // Action
      const found = await list(["t1"]);

      // Assert
      expect(found).toHaveLength(1);
      expect(found[0].message.toJSON().encryptedMessage).toEqual(message.toJSON().encryptedMessage);
      expect(found[0].message.id).toBe(message.id);
      expect(found[0].message.messageTs).toBe(message.messageTs);
      expect(found[0].source).toEqual({
        alertEnabled: true,
        channelEnabled: true,
        channelEncryptedConfig: encryptedConfig,
        channelProjectId: projectId,
        isMember: true
      });
    });

    test("should report disabled flags and a missing membership in the source", async () => {
      // Setup
      const { post, list } = await scenario({ alertEnabled: false, channelEnabled: false, member: false });
      await post("t1");

      // Action
      const found = await list(["t1"]);

      // Assert
      expect(found[0].source).toMatchObject({ alertEnabled: false, channelEnabled: false, isMember: false });
    });

    test("should return the oldest message first", async () => {
      // Setup
      const { post, list } = await scenario();
      const first = await post("t1");
      const second = await post("t1");
      const third = await post("t2");

      // Action
      const found = await list(["t1", "t2"]);

      // Assert
      expect(found.map((row) => row.message.id)).toEqual([first.id, second.id, third.id]);
    });

    test("should only return messages of the asked org, resource type and targets", async () => {
      // Setup
      const { harness, orgId, post, workflowIntegrationId, alertId, channelId } = await scenario();
      const wanted = await post("t1");
      await post("t2");
      const otherOrgId = await harness.newOrgId();
      const otherIntegrationId = await harness.newWorkflowIntegrationId(otherOrgId);
      await harness.store.create(
        AlertSlackMessage.create({
          orgId: otherOrgId,
          alertId: await harness.newAlert(otherOrgId),
          alertChannelId: await harness.newChannel(otherOrgId),
          workflowIntegrationId: otherIntegrationId,
          slackChannelId: "C1",
          messageTs: "1.1",
          resourceType: RESOURCE_TYPE,
          targetId: "t1",
          encryptedMessage: randomBytes(8)
        })
      );
      await harness.store.create(
        AlertSlackMessage.create({
          orgId,
          alertId,
          alertChannelId: channelId,
          workflowIntegrationId,
          slackChannelId: "C1",
          messageTs: "2.2",
          resourceType: "other-resource",
          targetId: "t1",
          encryptedMessage: randomBytes(8)
        })
      );

      // Action
      const found = await harness.store.listByTargets({ orgId, resourceType: RESOURCE_TYPE, targetIds: ["t1"] });

      // Assert
      expect(found.map((row) => row.message.id)).toEqual([wanted.id]);
    });

    test("should return nothing for no targets", async () => {
      // Setup
      const { post, list } = await scenario();
      await post("t1");

      // Action
      const found = await list([]);

      // Assert
      expect(found).toEqual([]);
    });

    test("should delete one message by id", async () => {
      // Setup
      const { harness, post, list } = await scenario();
      const gone = await post("t1");
      const kept = await post("t1");

      // Action
      await harness.store.deleteById(gone.id);

      // Assert
      expect((await list(["t1"])).map((row) => row.message.id)).toEqual([kept.id]);
    });

    describe("detachFromAlerts", () => {
      test("should keep a message whose alert still posts there, with a copy of the channel config", async () => {
        // Setup
        const { harness, alertId, post, list, encryptedConfig, projectId } = await scenario();
        const message = await post("t1");

        // Action
        await harness.store.detachFromAlerts([alertId]);

        // Assert
        const [found] = await list(["t1"]);
        expect(found.message.id).toBe(message.id);
        expect(found.source).toBeNull();
        expect(found.message.alertId).toBeNull();
        expect(found.message.alertChannelId).toBeNull();
        expect(found.message.isDetached()).toBe(true);
        expect(found.message.detachedEncryptedConfig).toEqual(encryptedConfig);
        expect(found.message.detachedProjectId).toBe(projectId);
      });

      test.each([
        ["the alert is disabled", { alertEnabled: false }],
        ["the channel is disabled", { channelEnabled: false }],
        ["the alert no longer uses the channel", { member: false }]
      ])("should drop a message when %s", async (_label, input) => {
        // Setup
        const { harness, alertId, post, list } = await scenario(input);
        await post("t1");

        // Action
        await harness.store.detachFromAlerts([alertId]);

        // Assert
        expect(await list(["t1"])).toEqual([]);
      });

      test("should leave messages of other alerts alone", async () => {
        // Setup
        const { harness, orgId, channelId, post, list } = await scenario();
        const otherAlertId = await harness.newAlert(orgId, { enabled: false });
        await harness.addMembership(otherAlertId, channelId);
        const untouched = await post("t1", { alertId: otherAlertId });
        const detachedAlertId = await harness.newAlert(orgId);
        await harness.addMembership(detachedAlertId, channelId);
        await post("t2", { alertId: detachedAlertId });

        // Action
        await harness.store.detachFromAlerts([detachedAlertId]);

        // Assert
        const [stillAttached] = await list(["t1"]);
        expect(stillAttached.message.id).toBe(untouched.id);
        expect(stillAttached.message.alertId).toBe(otherAlertId);
        expect(stillAttached.source).not.toBeNull();
        expect((await list(["t2"]))[0].message.isDetached()).toBe(true);
      });

      test("should do nothing for no alerts", async () => {
        // Setup
        const { harness, post, list } = await scenario({ alertEnabled: false });
        await post("t1");

        // Action
        await harness.store.detachFromAlerts([]);

        // Assert
        expect(await list(["t1"])).toHaveLength(1);
      });
    });

    describe("deleteCreatedBefore", () => {
      test("should delete only messages created before the cutoff and return how many", async () => {
        // Setup
        const { harness, post, list } = await scenario();
        const old = await post("t1");
        const alsoOld = await post("t1");
        const recent = await post("t1");
        await harness.backdate(old.id, hoursAgo(30));
        await harness.backdate(alsoOld.id, hoursAgo(26));

        // Action
        const removed = await harness.store.deleteCreatedBefore(hoursAgo(24));

        // Assert
        expect(removed).toBeGreaterThanOrEqual(2);
        expect((await list(["t1"])).map((row) => row.message.id)).toEqual([recent.id]);
      });

      test("should return zero when nothing is old enough", async () => {
        // Setup
        const { harness, post, list } = await scenario();
        await post("t1");

        // Action
        await harness.store.deleteCreatedBefore(hoursAgo(24 * 365));

        // Assert
        expect(await list(["t1"])).toHaveLength(1);
      });
    });
  });
};
