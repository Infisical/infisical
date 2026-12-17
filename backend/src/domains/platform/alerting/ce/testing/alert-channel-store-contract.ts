import { randomBytes, randomUUID } from "node:crypto";

import { DatabaseError } from "@app/lib/errors";

import { AlertChannel } from "../models/alert-channel";
import { ChannelRecipients, TChannelRecipientRecord } from "../models/channel-recipients";
import { AlertChannelType, AlertPrincipalType } from "../models/enums";
import { alertChannel, restoredChannel, userRecipient } from "./alert-fixture";
import { createAlertWithChannels, TAlertStoresHarness } from "./alert-store-contract";

const byPrincipal = (a: TChannelRecipientRecord, b: TChannelRecipientRecord) =>
  `${a.principalType}:${a.principalId}` < `${b.principalType}:${b.principalId}` ? -1 : 1;

// Recipients have no order column, so they are compared as sets.
const comparable = (channel: AlertChannel | null) => {
  if (!channel) return channel;
  const record = channel.toJSON();
  return { ...record, recipients: [...record.recipients].sort(byPrincipal) };
};

const groupRecipient = (groupId: string = randomUUID()): TChannelRecipientRecord => ({
  principalType: AlertPrincipalType.Group,
  principalId: groupId
});

export const describeAlertChannelStoreContract = (name: string, setup: () => Promise<TAlertStoresHarness>) => {
  describe(`${name} alert channel store contract`, () => {
    describe("create", () => {
      test("should return the channel with its recipients as stored", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const projectId = await harness.newProjectId(orgId);
        const { alert } = await createAlertWithChannels(harness, { orgId, projectId });
        const channel = alertChannel({
          orgId,
          projectId,
          recipients: [
            userRecipient(),
            groupRecipient(),
            { principalType: AlertPrincipalType.Email, principalId: "a@b.c" }
          ]
        });

        // Action
        const created = await harness.alertChannelStore.create(channel, alert.id);

        // Assert
        expect(comparable(await harness.alertChannelStore.findById(channel.id))).toEqual(comparable(created));
        expect(comparable(created)).toEqual({
          ...comparable(channel),
          createdAt: created.createdAt,
          updatedAt: created.updatedAt
        });
        expect((await harness.alertStore.findById(alert.id))?.channelIds).toContain(channel.id);
      });

      test("should keep a Slack app channel's workflow integration", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const workflowIntegrationId = await harness.newWorkflowIntegrationId(orgId);

        // Action
        const { channels } = await createAlertWithChannels(harness, {
          orgId,
          channels: [{ channelType: AlertChannelType.SlackApp, workflowIntegrationId }]
        });

        // Assert
        expect((await harness.alertChannelStore.findById(channels[0].id))?.workflowIntegrationId).toBe(
          workflowIntegrationId
        );
      });

      test("should refuse a channel for an alert that does not exist", async () => {
        // Setup
        const harness = await setup();
        const channel = alertChannel({ orgId: await harness.newOrgId() });

        // Action
        const result = harness.alertChannelStore.create(channel, randomUUID());

        // Assert
        await expect(result).rejects.toBeInstanceOf(DatabaseError);
      });

      test("should return null for a channel that does not exist", async () => {
        // Setup
        const { alertChannelStore } = await setup();

        // Action
        const found = await alertChannelStore.findById(randomUUID());

        // Assert
        expect(found).toBeNull();
      });
    });

    describe("listByAlertId", () => {
      test("should list the alert's channels, oldest first", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const { alert, channels } = await createAlertWithChannels(harness, {
          orgId,
          channels: [{}, { channelType: AlertChannelType.Webhook }, { enabled: false }]
        });
        await createAlertWithChannels(harness, { orgId });

        // Action
        const listed = await harness.alertChannelStore.listByAlertId(alert.id);
        const locked = await harness.alertChannelStore.listByAlertIdForUpdate(alert.id);

        // Assert
        expect(listed.map((c) => c.id)).toEqual(channels.map((c) => c.id));
        expect(locked.map(comparable)).toEqual(listed.map(comparable));
      });

      test("should return each channel with its recipients, and an empty list for a channel with none", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const recipients = [
          groupRecipient(),
          { principalType: AlertPrincipalType.Email, principalId: "ops@example.com" }
        ];
        const { alert, channels } = await createAlertWithChannels(harness, {
          orgId,
          channels: [{ recipients }, { channelType: AlertChannelType.Webhook, recipients: [] }]
        });

        // Action
        const listed = await harness.alertChannelStore.listByAlertId(alert.id);

        // Assert
        expect(listed.map((channel) => comparable(channel)?.recipients)).toEqual([
          [...recipients].sort(byPrincipal),
          []
        ]);
        expect(listed.map((channel) => channel.id)).toEqual(channels.map((channel) => channel.id));
      });

      test("should list the channels of several alerts once each", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const { alert: first, channels: firstChannels } = await createAlertWithChannels(harness, { orgId });
        const { alert: second, channels: secondChannels } = await createAlertWithChannels(harness, {
          orgId,
          channels: [{}, {}]
        });
        const loaded = (await harness.alertStore.findById(second.id))!;
        loaded.replaceChannels([...loaded.channelIds, firstChannels[0].id]);
        await harness.alertStore.save(loaded);
        await createAlertWithChannels(harness, { orgId });

        // Action
        const listed = await harness.alertChannelStore.listByAlertIds([first.id, second.id]);
        const none = await harness.alertChannelStore.listByAlertIds([]);

        // Assert
        expect(listed.map((c) => c.id)).toEqual([...firstChannels, ...secondChannels].map((c) => c.id));
        expect(none).toEqual([]);
      });
    });

    describe("listAlertsByWorkflowIntegration", () => {
      test("should list each alert posting through the integration once, with its project", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const projectId = await harness.newProjectId(orgId);
        const workflowIntegrationId = await harness.newWorkflowIntegrationId(orgId);
        const slackApp = { channelType: AlertChannelType.SlackApp, workflowIntegrationId };
        const { alert: projectAlert } = await createAlertWithChannels(harness, {
          orgId,
          projectId,
          channels: [slackApp, slackApp]
        });
        const { alert: orgAlert } = await createAlertWithChannels(harness, { orgId, channels: [slackApp] });
        await createAlertWithChannels(harness, {
          orgId,
          channels: [{ ...slackApp, workflowIntegrationId: await harness.newWorkflowIntegrationId(orgId) }]
        });

        // Action
        const found = await harness.alertChannelStore.listAlertsByWorkflowIntegration(workflowIntegrationId);

        // Assert
        expect(found).toEqual(
          [
            { alertId: projectAlert.id, projectId },
            { alertId: orgAlert.id, projectId: null }
          ].sort((a, b) => (a.alertId < b.alertId ? -1 : 1))
        );
      });
    });

    describe("save", () => {
      test("should write the channel and replace its recipients", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const { channels } = await createAlertWithChannels(harness, { orgId });
        const loaded = (await harness.alertChannelStore.findById(channels[0].id))!;
        const updatedBefore = loaded.updatedAt;
        const config = randomBytes(16);
        const recipients = [userRecipient(), groupRecipient()];
        loaded.rename("renamed");
        loaded.changeConfig(config, null);
        loaded.disable();
        loaded.replaceRecipients(ChannelRecipients.restore(recipients));

        // Action
        const saved = await harness.alertChannelStore.save(loaded);

        // Assert
        const found = await harness.alertChannelStore.findById(loaded.id);
        expect(comparable(found)).toEqual(comparable(saved));
        expect(found).toMatchObject({ name: "renamed", enabled: false });
        expect(found?.encryptedConfig).toEqual(config);
        expect(found?.recipients.toJSON()).toEqual(expect.arrayContaining(recipients));
        expect(found?.recipients.size).toBe(2);
        expect(found!.updatedAt.getTime()).toBeGreaterThan(updatedBefore.getTime());
      });

      test("should leave the stored recipients alone when the edit did not replace them", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const { channels } = await createAlertWithChannels(harness, { orgId });
        const loaded = (await harness.alertChannelStore.findById(channels[0].id))!;
        const [removed, kept] = loaded.recipients.toJSON();
        await harness.alertChannelStore.deleteRecipients([{ channelId: loaded.id, ...removed }]);
        loaded.rename("renamed");

        // Action
        const saved = await harness.alertChannelStore.save(loaded);

        // Assert
        const found = await harness.alertChannelStore.findById(loaded.id);
        expect(found?.name).toBe("renamed");
        expect(found?.recipients.toJSON()).toEqual([kept]);
        expect(saved?.recipients.toJSON()).toEqual([kept]);
      });

      test("should return null when the channel is gone", async () => {
        // Setup
        const harness = await setup();
        const { channels } = await createAlertWithChannels(harness, { orgId: await harness.newOrgId() });
        const loaded = (await harness.alertChannelStore.findById(channels[0].id))!;
        await harness.alertChannelStore.deleteByIds([loaded.id]);
        loaded.rename("renamed");

        // Action
        const saved = await harness.alertChannelStore.save(loaded);

        // Assert
        expect(saved).toBeNull();
      });
    });

    describe("deleteByIds", () => {
      test("should delete the channels and detach them from their alert", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const { alert, channels } = await createAlertWithChannels(harness, { orgId, channels: [{}, {}] });

        // Action
        await harness.alertChannelStore.deleteByIds([channels[0].id]);

        // Assert
        expect(await harness.alertChannelStore.findById(channels[0].id)).toBeNull();
        expect((await harness.alertStore.findById(alert.id))?.channelIds).toEqual([channels[1].id]);
        expect(
          await harness.alertStore.listRecipientsForResources({
            resourceType: alert.resourceType,
            resourceIds: [alert.resourceId!],
            channelType: AlertChannelType.Email,
            principalType: AlertPrincipalType.User
          })
        ).toHaveLength(channels[1].recipients.size);
      });
    });

    describe("listRecipientsByPrincipals", () => {
      test("should list the principals' rows with their channel's scope", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const projectId = await harness.newProjectId(orgId);
        const [userId, groupId] = [randomUUID(), randomUUID()];
        const { channels: projectChannels } = await createAlertWithChannels(harness, {
          orgId,
          projectId,
          channels: [{ recipients: [userRecipient(userId), groupRecipient(groupId)] }]
        });
        const { channels: orgChannels } = await createAlertWithChannels(harness, {
          orgId,
          channels: [{ recipients: [userRecipient(userId), userRecipient()] }]
        });

        // Action
        const found = await harness.alertChannelStore.listRecipientsByPrincipals([
          { principalType: AlertPrincipalType.User, principalIds: [userId] },
          { principalType: AlertPrincipalType.Group, principalIds: [groupId] },
          { principalType: AlertPrincipalType.Email, principalIds: [] }
        ]);

        // Assert
        expect(found).toHaveLength(3);
        expect(found).toEqual(
          expect.arrayContaining([
            {
              channelId: projectChannels[0].id,
              orgId,
              projectId,
              principalType: AlertPrincipalType.User,
              principalId: userId
            },
            {
              channelId: projectChannels[0].id,
              orgId,
              projectId,
              principalType: AlertPrincipalType.Group,
              principalId: groupId
            },
            {
              channelId: orgChannels[0].id,
              orgId,
              projectId: null,
              principalType: AlertPrincipalType.User,
              principalId: userId
            }
          ])
        );
      });

      test("should list nothing for no principals", async () => {
        // Setup
        const harness = await setup();
        await createAlertWithChannels(harness, { orgId: await harness.newOrgId() });

        // Action
        const found = await harness.alertChannelStore.listRecipientsByPrincipals([
          { principalType: AlertPrincipalType.User, principalIds: [] }
        ]);

        // Assert
        expect(found).toEqual([]);
      });
    });

    describe("deleteRecipients", () => {
      test("should delete the rows and disable the email channels left with none", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const [userId, keptUserId] = [randomUUID(), randomUUID()];
        const { channels } = await createAlertWithChannels(harness, {
          orgId,
          channels: [
            { recipients: [userRecipient(userId)] },
            { recipients: [userRecipient(userId), userRecipient(keptUserId)] }
          ]
        });
        const row = (channelId: string) => ({ channelId, principalType: AlertPrincipalType.User, principalId: userId });

        // Action
        await harness.alertChannelStore.deleteRecipients([row(channels[0].id), row(channels[1].id)]);

        // Assert
        const [emptied, kept] = [
          await harness.alertChannelStore.findById(channels[0].id),
          await harness.alertChannelStore.findById(channels[1].id)
        ];
        expect(emptied).toMatchObject({ enabled: false });
        expect(emptied?.recipients.size).toBe(0);
        expect(kept).toMatchObject({ enabled: true });
        expect(kept?.recipients.toJSON()).toEqual([userRecipient(keptUserId)]);
      });

      test("should leave a channel that delivers without recipients enabled", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const { alert } = await createAlertWithChannels(harness, { orgId });
        const userId = randomUUID();
        const webhook = restoredChannel(alertChannel({ orgId, channelType: AlertChannelType.Webhook }), [
          userRecipient(userId)
        ]);
        await harness.alertChannelStore.create(webhook, alert.id);

        // Action
        await harness.alertChannelStore.deleteRecipients([
          { channelId: webhook.id, principalType: AlertPrincipalType.User, principalId: userId }
        ]);

        // Assert
        const found = await harness.alertChannelStore.findById(webhook.id);
        expect(found).toMatchObject({ enabled: true });
        expect(found?.recipients.size).toBe(0);
      });

      test("should leave other channels' rows of the principal", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const userId = randomUUID();
        const { channels } = await createAlertWithChannels(harness, {
          orgId,
          channels: [{ recipients: [userRecipient(userId)] }, { recipients: [userRecipient(userId)] }]
        });

        // Action
        await harness.alertChannelStore.deleteRecipients([
          { channelId: channels[0].id, principalType: AlertPrincipalType.User, principalId: userId }
        ]);

        // Assert
        expect((await harness.alertChannelStore.findById(channels[1].id))?.recipients.toJSON()).toEqual([
          userRecipient(userId)
        ]);
      });
    });

    describe("deleteRecipientsByPrincipals", () => {
      test("should delete the principals' rows everywhere and disable the emptied email channels", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const projectId = await harness.newProjectId(orgId);
        const groupId = randomUUID();
        const keptUser = userRecipient();
        const { channels: emptied } = await createAlertWithChannels(harness, {
          orgId,
          projectId,
          channels: [{ recipients: [groupRecipient(groupId)] }]
        });
        const { channels: kept } = await createAlertWithChannels(harness, {
          orgId: await harness.newOrgId(),
          channels: [{ recipients: [groupRecipient(groupId), keptUser] }]
        });

        // Action
        await harness.alertChannelStore.deleteRecipientsByPrincipals({
          principalType: AlertPrincipalType.Group,
          principalIds: [groupId]
        });

        // Assert
        expect(await harness.alertChannelStore.findById(emptied[0].id)).toMatchObject({ enabled: false });
        const keptChannel = await harness.alertChannelStore.findById(kept[0].id);
        expect(keptChannel).toMatchObject({ enabled: true });
        expect(keptChannel?.recipients.toJSON()).toEqual([keptUser]);
      });
    });

    describe("listUserRecipients", () => {
      test("should page through user rows by channel and user, with the channel's scope", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const projectId = await harness.newProjectId(orgId);
        const userIds = [randomUUID(), randomUUID(), randomUUID()].sort();
        const { channels } = await createAlertWithChannels(harness, {
          orgId,
          projectId,
          channels: [{ recipients: [...userIds.map((id) => userRecipient(id)), groupRecipient()] }]
        });
        const channelId = channels[0].id;
        const start = { channelId, userId: "" };

        // Action
        const firstPage = await harness.alertChannelStore.listUserRecipients({ after: start, limit: 2 });
        const secondPage = await harness.alertChannelStore.listUserRecipients({
          after: { channelId, userId: firstPage[1].principalId },
          limit: 2
        });

        // Assert
        const expected = userIds.map((principalId) => ({
          channelId,
          orgId,
          projectId,
          principalType: AlertPrincipalType.User,
          principalId
        }));
        expect(firstPage).toEqual(expected.slice(0, 2));
        expect(secondPage[0]).toEqual(expected[2]);
        expect(secondPage.slice(1).every((row) => row.channelId > channelId)).toBe(true);
      });

      test("should list only user rows, ordered by channel and user", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        await createAlertWithChannels(harness, {
          orgId,
          channels: [{ recipients: [userRecipient(), groupRecipient()] }, { recipients: [userRecipient()] }]
        });

        // Action
        const rows = await harness.alertChannelStore.listUserRecipients({ limit: 50 });

        // Assert
        expect(rows.every((row) => row.principalType === AlertPrincipalType.User)).toBe(true);
        const keys = rows.map((row) => `${row.channelId}:${row.principalId}`);
        const sorted = [...keys].sort();
        expect(keys).toEqual(sorted);
      });
    });
  });
};
