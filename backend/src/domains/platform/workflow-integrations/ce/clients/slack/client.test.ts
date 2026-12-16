import { ErrorCode } from "@slack/web-api";
import { describe, expect, test, vi } from "vitest";

import { ChatPostFailure } from "../../models/enums";
import { SlackClient } from "./client";

const { lookupByEmail } = vi.hoisted(() => ({
  lookupByEmail: vi.fn<(args: { email: string }) => Promise<unknown>>()
}));

vi.mock("@slack/web-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@slack/web-api")>()),
  WebClient: vi.fn(function MockWebClient() {
    return { users: { lookupByEmail } };
  })
}));

const lookUp = () => new SlackClient("state-secret").lookupUserByEmail({ botToken: "xoxb", email: "a@example.com" });

describe("SlackClient.lookupUserByEmail", () => {
  test("should return the Slack user for a confirmed full member", async () => {
    // Setup
    lookupByEmail.mockResolvedValueOnce({ user: { id: "U1", is_email_confirmed: true } });

    // Action
    const result = await lookUp();

    // Assert
    expect(result).toEqual({ slackUserId: "U1" });
  });

  test.each([
    ["an unconfirmed email", { is_email_confirmed: false }],
    ["an email without a confirmation flag", {}],
    ["a guest", { is_email_confirmed: true, is_restricted: true }],
    ["a single-channel guest", { is_email_confirmed: true, is_ultra_restricted: true }],
    ["a bot", { is_email_confirmed: true, is_bot: true }],
    ["a deactivated account", { is_email_confirmed: true, deleted: true }]
  ])("should not match %s", async (_, user) => {
    // Setup
    lookupByEmail.mockResolvedValueOnce({ user: { id: "U1", ...user } });

    // Action
    const result = await lookUp();

    // Assert
    expect(result).toEqual({ slackUserId: null });
  });

  test("should read Slack's users_not_found as no user", async () => {
    // Setup
    lookupByEmail.mockRejectedValueOnce({ code: ErrorCode.PlatformError, data: { error: "users_not_found" } });

    // Action
    const result = await lookUp();

    // Assert
    expect(result).toEqual({ slackUserId: null });
  });

  test("should report a revoked token as a refusal", async () => {
    // Setup
    lookupByEmail.mockRejectedValueOnce({ code: ErrorCode.PlatformError, data: { error: "token_revoked" } });

    // Action
    const result = await lookUp();

    // Assert
    expect(result).toEqual({ refused: { failure: ChatPostFailure.AuthRejected, providerError: "token_revoked" } });
  });
});
