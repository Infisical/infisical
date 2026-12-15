import { AlertSlackMessage } from "./alert-slack-message";

const created = () =>
  AlertSlackMessage.create({
    orgId: "org-1",
    alertId: "alert-1",
    alertChannelId: "channel-1",
    workflowIntegrationId: "wi-1",
    slackChannelId: "C1",
    messageTs: "1.1",
    resourceType: "pam.access-request",
    targetId: "t1",
    encryptedMessage: Buffer.from("secret")
  });

describe("AlertSlackMessage", () => {
  test("should be attached when created", () => {
    // Action
    const message = created();

    // Assert
    expect(message.isDetached()).toBe(false);
    expect(message.detachedEncryptedConfig).toBeNull();
  });

  test("should be detached once its alert is gone and the channel config was copied", () => {
    // Setup
    const record = created().toJSON();

    // Action
    const message = AlertSlackMessage.restore({
      ...record,
      alertId: null,
      alertChannelId: null,
      detachedEncryptedConfig: Buffer.from("config"),
      detachedProjectId: "project-1"
    });

    // Assert
    expect(message.isDetached()).toBe(true);
    expect(message.detachedProjectId).toBe("project-1");
  });

  test("should not be detached when the alert is gone but no config was kept", () => {
    // Action
    const message = AlertSlackMessage.restore({ ...created().toJSON(), alertId: null, alertChannelId: null });

    // Assert
    expect(message.isDetached()).toBe(false);
  });

  test("should round trip through toJSON and restore", () => {
    // Setup
    const message = created();

    // Action
    const restored = AlertSlackMessage.restore(message.toJSON());

    // Assert
    expect(restored.toJSON()).toEqual(message.toJSON());
  });

  test("should not let a caller change the buffers it holds", () => {
    // Setup
    const message = created();

    // Action
    message.encryptedMessage.fill(0);

    // Assert
    expect(message.encryptedMessage.toString()).toBe("secret");
  });
});
