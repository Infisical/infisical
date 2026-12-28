import { randomUUID } from "node:crypto";

import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";

import { Alert } from "./alert";
import { AlertTriggerType, MAX_CHANNELS_PER_ALERT } from "./enums";

const input = (channelIds: string[] = [randomUUID()]) => ({
  orgId: randomUUID(),
  projectId: randomUUID(),
  resourceType: "pki.certificate",
  resourceId: randomUUID(),
  eventType: "pki.certificate.expiration",
  triggerType: AlertTriggerType.Scheduled,
  name: "Expiring soon",
  condition: { alertBefore: "30d" },
  createdByActorId: randomUUID(),
  createdByActorType: "user",
  channelIds
});

const channelIds = (count: number) => Array.from({ length: count }, () => randomUUID());

describe("Alert.create", () => {
  test("should default to enabled with no description", () => {
    // Setup
    const fields = input();

    // Action
    const alert = Alert.create(fields);

    // Assert
    expect(alert.toJSON()).toMatchObject({ ...fields, description: null, enabled: true });
    expect(alert.createdAt).toEqual(alert.updatedAt);
  });

  test("should give each alert its own id", () => {
    // Setup
    const fields = input();

    // Action
    const [first, second] = [Alert.create(fields), Alert.create(fields)];

    // Assert
    expect(first.id).not.toBe(second.id);
  });

  test("should refuse an alert with no channel", () => {
    // Setup
    const fields = input([]);

    // Action
    const result = () => Alert.create(fields);

    // Assert
    expect(result).toThrow(new RuleViolationError({ message: "At least one channel is required" }));
  });

  test("should refuse an alert with more channels than allowed", () => {
    // Setup
    const fields = input(channelIds(MAX_CHANNELS_PER_ALERT + 1));

    // Action
    const result = () => Alert.create(fields);

    // Assert
    expect(result).toThrow(
      new RuleViolationError({
        message: `An alert can have at most ${MAX_CHANNELS_PER_ALERT} channels, and this would leave it with ${MAX_CHANNELS_PER_ALERT + 1}`
      })
    );
  });

  test("should accept the most channels allowed", () => {
    // Setup
    const fields = input(channelIds(MAX_CHANNELS_PER_ALERT));

    // Action
    const alert = Alert.create(fields);

    // Assert
    expect(alert.channelIds).toHaveLength(MAX_CHANNELS_PER_ALERT);
  });
});

describe("Alert.restore", () => {
  test("should return the record it was given", () => {
    // Setup
    const record = { ...Alert.create(input()).toJSON(), enabled: false, description: "kept" };

    // Action
    const alert = Alert.restore(record);

    // Assert
    expect(alert.toJSON()).toEqual(record);
  });

  test("should not share its channel list with the record or callers", () => {
    // Setup
    const record = Alert.create(input()).toJSON();
    const alert = Alert.restore(record);

    // Action
    record.channelIds.push(randomUUID());
    alert.channelIds.push(randomUUID());

    // Assert
    expect(alert.channelIds).toHaveLength(1);
  });
});

describe("Alert.isScopeWide", () => {
  test("should be scope-wide only without a resource", () => {
    // Setup
    const bound = Alert.create(input());

    // Action
    const wide = Alert.create({ ...input(), resourceId: null });

    // Assert
    expect(wide.isScopeWide()).toBe(true);
    expect(bound.isScopeWide()).toBe(false);
  });
});

describe("Alert changes", () => {
  test("should rename, describe, change the condition and toggle", () => {
    // Setup
    const alert = Alert.create(input());

    // Action
    alert.rename("Renamed");
    alert.describe("Described");
    alert.changeCondition({ alertBefore: "1d" });
    alert.disable();

    // Assert
    expect(alert).toMatchObject({ name: "Renamed", description: "Described", enabled: false });
    expect(alert.condition).toEqual({ alertBefore: "1d" });
    alert.enable();
    expect(alert.enabled).toBe(true);
  });
});

describe("Alert.replaceChannels", () => {
  test("should replace the channel list", () => {
    // Setup
    const alert = Alert.create(input());
    const next = channelIds(2);

    // Action
    alert.replaceChannels(next);

    // Assert
    expect(alert.channelIds).toEqual(next);
  });

  test("should refuse an empty channel list", () => {
    // Setup
    const alert = Alert.create(input());

    // Action
    const result = () => alert.replaceChannels([]);

    // Assert
    expect(result).toThrow(new RuleViolationError({ message: "At least one channel is required" }));
    expect(alert.channelIds).toHaveLength(1);
  });

  test("should refuse more channels than allowed", () => {
    // Setup
    const alert = Alert.create(input());

    // Action
    const result = () => alert.replaceChannels(channelIds(MAX_CHANNELS_PER_ALERT + 1));

    // Assert
    expect(result).toThrow(RuleViolationError);
    expect(alert.channelIds).toHaveLength(1);
  });

  test("should refuse a channel listed twice", () => {
    // Setup
    const alert = Alert.create(input());
    const channelId = randomUUID();

    // Action
    const result = () => alert.replaceChannels([channelId, channelId]);

    // Assert
    expect(result).toThrow(new RuleViolationError({ message: "A channel can only be attached to an alert once" }));
    expect(alert.channelIds).not.toContain(channelId);
  });
});

describe("Alert.assertUnchangedSince", () => {
  test("should pass when updatedAt is the one read", () => {
    // Setup
    const alert = Alert.create(input());

    // Action
    const result = () => alert.assertUnchangedSince(new Date(alert.updatedAt));

    // Assert
    expect(result).not.toThrow();
  });

  test("should refuse when the alert changed since", () => {
    // Setup
    const alert = Alert.create(input());

    // Action
    const result = () => alert.assertUnchangedSince(new Date(alert.updatedAt.getTime() - 1));

    // Assert
    expect(result).toThrow(
      new StateConflictError({ message: "This alert was changed while you were saving it. Reload and try again." })
    );
  });
});

describe("Alert.copyTo", () => {
  test("should copy the alert onto another resource with the given channels", () => {
    // Setup
    const alert = Alert.create({ ...input(), description: "notes", enabled: false });
    const [resourceId, copiedChannelIds] = [randomUUID(), channelIds(1)];

    // Action
    const copy = alert.copyTo(resourceId, copiedChannelIds);

    // Assert
    const { id, resourceId: _resourceId, channelIds: _channelIds, createdAt, updatedAt, ...rest } = alert.toJSON();
    expect(copy.id).not.toBe(id);
    expect(copy.toJSON()).toMatchObject({ ...rest, resourceId, channelIds: copiedChannelIds });
  });
});
