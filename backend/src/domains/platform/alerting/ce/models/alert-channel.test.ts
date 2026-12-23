import { randomBytes, randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AlertChannel } from "./alert-channel";
import { ChannelRecipients } from "./channel-recipients";
import { AlertChannelType, AlertPrincipalType } from "./enums";

const users = (count = 1) =>
  ChannelRecipients.restore(
    Array.from({ length: count }, () => ({ principalType: AlertPrincipalType.User, principalId: randomUUID() }))
  );

const input = (channelType: AlertChannelType, recipients: ChannelRecipients) => ({
  orgId: randomUUID(),
  projectId: randomUUID(),
  name: "On call",
  channelType,
  encryptedConfig: randomBytes(16),
  workflowIntegrationId: null,
  createdByActorId: randomUUID(),
  createdByActorType: "user",
  recipients
});

describe("AlertChannel.create", () => {
  test("should default to enabled", () => {
    // Setup
    const fields = input(AlertChannelType.Email, users());

    // Action
    const channel = AlertChannel.create(fields);

    // Assert
    expect(channel.enabled).toBe(true);
    expect(channel.toJSON()).toMatchObject({ ...fields, recipients: fields.recipients.toJSON(), enabled: true });
  });

  test("should refuse an email channel without recipients", () => {
    // Setup
    const fields = input(AlertChannelType.Email, ChannelRecipients.none());

    // Action
    const result = () => AlertChannel.create(fields);

    // Assert
    expect(result).toThrow(new RuleViolationError({ message: "email channels require at least one recipient" }));
  });

  test.each([AlertChannelType.Slack, AlertChannelType.SlackApp, AlertChannelType.Webhook, AlertChannelType.PagerDuty])(
    "should refuse recipients on a %s channel",
    (channelType) => {
      // Setup
      const fields = input(channelType, users());

      // Action
      const result = () => AlertChannel.create(fields);

      // Assert
      expect(result).toThrow(new RuleViolationError({ message: `${channelType} channels do not take recipients` }));
    }
  );

  test("should accept a webhook channel without recipients", () => {
    // Setup
    const fields = input(AlertChannelType.Webhook, ChannelRecipients.none());

    // Action
    const channel = AlertChannel.create(fields);

    // Assert
    expect(channel.isDirected()).toBe(false);
    expect(channel.recipients.size).toBe(0);
  });
});

describe("AlertChannel.restore", () => {
  test("should return the record it was given", () => {
    // Setup
    const record = { ...AlertChannel.create(input(AlertChannelType.Email, users(2))).toJSON(), enabled: false };

    // Action
    const channel = AlertChannel.restore(record);

    // Assert
    expect(channel.toJSON()).toEqual(record);
    expect(channel.isDirected()).toBe(true);
  });
});

describe("AlertChannel.encryptedConfig", () => {
  test("should not let a caller change the stored config", () => {
    // Setup
    const channel = AlertChannel.create(input(AlertChannelType.Webhook, ChannelRecipients.none()));
    const before = Buffer.from(channel.encryptedConfig);

    // Action
    channel.encryptedConfig.fill(0);

    // Assert
    expect(channel.encryptedConfig).toEqual(before);
  });
});

describe("AlertChannel changes", () => {
  test("should rename, change the config and toggle", () => {
    // Setup
    const channel = AlertChannel.create(input(AlertChannelType.SlackApp, ChannelRecipients.none()));
    const [config, workflowIntegrationId] = [randomBytes(8), randomUUID()];

    // Action
    channel.rename("Renamed");
    channel.changeConfig(config, workflowIntegrationId);
    channel.disable();

    // Assert
    expect(channel).toMatchObject({ name: "Renamed", workflowIntegrationId, enabled: false });
    expect(channel.encryptedConfig).toEqual(config);
    channel.enable();
    expect(channel.enabled).toBe(true);
  });
});

describe("AlertChannel.replaceRecipients", () => {
  test("should replace the recipients", () => {
    // Setup
    const channel = AlertChannel.create(input(AlertChannelType.Email, users()));
    const next = users(3);

    // Action
    channel.replaceRecipients(next);

    // Assert
    expect(channel.recipients.toJSON()).toEqual(next.toJSON());
    expect(channel.hasReplacedRecipients).toBe(true);
  });

  test("should not mark the recipients replaced on other edits", () => {
    // Setup
    const channel = AlertChannel.create(input(AlertChannelType.Email, users()));

    // Action
    channel.rename("renamed");
    channel.disable();

    // Assert
    expect(channel.hasReplacedRecipients).toBe(false);
  });

  test("should refuse leaving an email channel without recipients", () => {
    // Setup
    const channel = AlertChannel.create(input(AlertChannelType.Email, users()));

    // Action
    const result = () => channel.replaceRecipients(ChannelRecipients.none());

    // Assert
    expect(result).toThrow(new RuleViolationError({ message: "email channels require at least one recipient" }));
    expect(channel.recipients.size).toBe(1);
    expect(channel.hasReplacedRecipients).toBe(false);
  });

  test("should refuse recipients on a webhook channel", () => {
    // Setup
    const channel = AlertChannel.create(input(AlertChannelType.Webhook, ChannelRecipients.none()));

    // Action
    const result = () => channel.replaceRecipients(users());

    // Assert
    expect(result).toThrow(new RuleViolationError({ message: "webhook channels do not take recipients" }));
    expect(channel.recipients.size).toBe(0);
  });
});

describe("AlertChannel.copy", () => {
  test("should copy every setting under a new id", () => {
    // Setup
    const channel = AlertChannel.create(input(AlertChannelType.Email, users(2)));
    channel.disable();

    // Action
    const copy = channel.copy();

    // Assert
    const { id, createdAt, updatedAt, ...rest } = channel.toJSON();
    expect(copy.id).not.toBe(id);
    expect(copy.toJSON()).toMatchObject(rest);
  });
});
