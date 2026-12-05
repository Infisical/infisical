import { describe, expect, test } from "vitest";

import { slackInstallation } from "../testing/workflow-integration-fixture";

describe("SlackInstallation.canSendDirectMessages", () => {
  test.each([
    [[], false],
    [["chat:write", "im:write", "users:read"], false],
    [["chat:write", "im:write", "users:read", "users:read.email"], true]
  ])("should read the bot scopes %j as %s", (botScopes, expected) => {
    // Setup
    const installation = slackInstallation({ botScopes });

    // Action
    const result = installation.canSendDirectMessages();

    // Assert
    expect(result).toBe(expected);
  });
});
