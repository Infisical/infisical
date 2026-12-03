import { createHash } from "node:crypto";

import { ResourceType } from "../../ce/models/resource-ref";
import { EnrollmentToken } from "./enrollment-token";

const now = new Date("2026-01-01T00:00:00Z");

describe("EnrollmentToken.issue", () => {
  test.each([
    [ResourceType.Gateway, "gwe_"],
    [ResourceType.Relay, "gwe_"],
    [ResourceType.Kmip, "gwe_"],
    [ResourceType.AgentVaultProxy, "avp_"]
  ])("should prefix a %s token with %s and store only its hash", (resourceType, prefix) => {
    // Setup
    const input = { orgId: "org-1", bindingId: "binding-1", resourceType };

    // Action
    const { token, plainToken } = EnrollmentToken.issue(input, now);

    // Assert
    expect(plainToken).toMatch(new RegExp(`^${prefix}[A-Za-z0-9_-]{43}$`));
    expect(token.tokenHash).toBe(createHash("sha256").update(plainToken).digest("hex"));
    expect(token.tokenHash).toBe(EnrollmentToken.hash(plainToken));
    expect(JSON.stringify(token.toJSON())).not.toContain(plainToken);
    expect(token).toMatchObject({ orgId: "org-1", bindingId: "binding-1", ttl: 3600 });
  });

  test("should issue a different token each time", () => {
    // Setup
    const input = { orgId: "org-1", bindingId: "binding-1", resourceType: ResourceType.Gateway };

    // Action
    const first = EnrollmentToken.issue(input, now);
    const second = EnrollmentToken.issue(input, now);

    // Assert
    expect(first.plainToken).not.toBe(second.plainToken);
    expect(first.token.id).not.toBe(second.token.id);
  });
});

describe("EnrollmentToken.isExpired", () => {
  test("should expire an hour after issue", () => {
    // Setup
    const { token } = EnrollmentToken.issue({ orgId: "o", bindingId: "b", resourceType: ResourceType.Relay }, now);

    // Action
    const results = [
      token.isExpired(new Date("2026-01-01T01:00:00Z")),
      token.isExpired(new Date("2026-01-01T01:00:00.001Z"))
    ];

    // Assert
    expect(token.expiresAt).toEqual(new Date("2026-01-01T01:00:00Z"));
    expect(results).toEqual([false, true]);
  });

  test("should round trip through restore", () => {
    // Setup
    const { token } = EnrollmentToken.issue({ orgId: "o", bindingId: "b", resourceType: ResourceType.Relay }, now);

    // Action
    const restored = EnrollmentToken.restore(token.toJSON());

    // Assert
    expect(restored.toJSON()).toEqual(token.toJSON());
  });
});
