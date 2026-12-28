import { describe, expect, test } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AzureAdcsClient } from "./client";

describe("AzureAdcsClient.validateCredentials", () => {
  test("reports credentials the client cannot parse as a validation failure, not a crash", async () => {
    const credentials = { username: "CORP\\svc", password: "pw" } as unknown as Parameters<
      typeof AzureAdcsClient.validateCredentials
    >[0];

    const result = AzureAdcsClient.validateCredentials(credentials);

    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      "Failed to validate Azure ADCS connection: Unable to validate ADCS connection. Details: "
    );
  });

  test("passes a malformed username through with its own message", async () => {
    const result = AzureAdcsClient.validateCredentials({
      username: "A\\B\\C",
      password: "pw",
      adcsUrl: "https://adcs.example.com"
    });

    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("Invalid domain\\username format. Expected format: DOMAIN\\username");
  });
});
