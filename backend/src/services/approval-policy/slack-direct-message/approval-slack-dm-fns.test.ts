import { WebClient } from "@slack/web-api";
import { describe, expect, it } from "vitest";

import { TSlackPayload } from "@app/lib/slack/slack-webhook";
import { hasSlackDirectMessageScopes, isReturnPathInOrg } from "@app/services/slack/slack-scopes";

import {
  isSlackAuthError,
  lookUpSlackUserIdByEmail,
  SLACK_DECISION_BLOCK_ID,
  withoutDecisionButtons
} from "./approval-slack-dm-fns";

describe("withoutDecisionButtons", () => {
  it("should remove the decision buttons and keep the View in Infisical link", () => {
    // Setup
    const message: TSlackPayload = {
      text: "request",
      blocks: [{ type: "header", text: { type: "plain_text", text: "PAM Access Request" } }],
      attachments: [
        {
          color: "#1f6feb",
          blocks: [
            {
              type: "actions",
              block_id: SLACK_DECISION_BLOCK_ID,
              elements: [{ type: "button", text: { type: "plain_text", text: "Approve" }, value: "id" }]
            },
            {
              type: "actions",
              elements: [{ type: "button", text: { type: "plain_text", text: "View in Infisical" }, url: "https://x" }]
            }
          ]
        }
      ]
    };

    // Action
    const stripped = withoutDecisionButtons(message);

    // Assert
    expect(stripped.attachments?.[0].blocks).toEqual([message.attachments![0].blocks[1]]);
  });
});

describe("hasSlackDirectMessageScopes", () => {
  it.each([
    [null, false],
    [["chat:write", "im:write", "users:read"], false],
    [["chat:write", "im:write", "users:read", "users:read.email"], true]
  ])("should read %j as %s", (botScopes, expected) => {
    // Action
    const result = hasSlackDirectMessageScopes(botScopes);

    // Assert
    expect(result).toBe(expected);
  });
});

describe("isReturnPathInOrg", () => {
  it.each([
    ["/organizations/org-1/pam/accounts?tab=approvals", true],
    ["/organizations/org-2/pam/accounts", false],
    ["https://evil.example.com/organizations/org-1/", false],
    [undefined, false]
  ])("should read %s as %s", (returnTo, expected) => {
    // Action
    const result = isReturnPathInOrg("org-1", returnTo);

    // Assert
    expect(result).toBe(expected);
  });
});

describe("lookUpSlackUserIdByEmail", () => {
  const clientReturning = (user: Record<string, unknown>) =>
    ({ users: { lookupByEmail: async () => ({ user: { id: "U1", ...user } }) } }) as unknown as WebClient;

  it("should return the Slack user for a confirmed full member", async () => {
    // Action
    const slackUserId = await lookUpSlackUserIdByEmail(clientReturning({ is_email_confirmed: true }), "a@example.com");

    // Assert
    expect(slackUserId).toBe("U1");
  });

  it.each([
    ["an unconfirmed email", { is_email_confirmed: false }],
    ["an email without a confirmation flag", {}],
    ["a guest", { is_restricted: true }],
    ["a single-channel guest", { is_ultra_restricted: true }],
    ["a bot", { is_bot: true }],
    ["a deactivated account", { deleted: true }]
  ])("should not match %s", async (_, user) => {
    // Action
    const slackUserId = await lookUpSlackUserIdByEmail(clientReturning(user), "a@example.com");

    // Assert
    expect(slackUserId).toBeNull();
  });
});

describe("isSlackAuthError", () => {
  const platformError = (error: string) => ({ code: "slack_webapi_platform_error", data: { error } });

  it.each(["token_revoked", "invalid_auth", "account_inactive"])("should treat %s as an auth error", (error) => {
    expect(isSlackAuthError(platformError(error))).toBe(true);
  });

  it("should not treat a rate limit as an auth error", () => {
    expect(isSlackAuthError({ code: "slack_webapi_rate_limited_error" })).toBe(false);
  });
});
