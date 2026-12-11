import { ScimToken } from "./scim-token";

const createdAt = new Date("2026-01-01T00:00:00Z");

describe("ScimToken", () => {
  test("should expire ttlDays after creation", () => {
    // Setup
    const token = ScimToken.create({ orgId: "org-1", description: "okta", ttlDays: 30 }, createdAt);

    // Action
    const lastValid = token.isExpired(new Date("2026-01-31T00:00:00Z"));
    const after = token.isExpired(new Date("2026-01-31T00:00:01Z"));

    // Assert
    expect(token.expiresAt).toEqual(new Date("2026-01-31T00:00:00Z"));
    expect(lastValid).toBe(false);
    expect(after).toBe(true);
  });

  test("should never expire with a ttl of zero days", () => {
    // Setup
    const token = ScimToken.create({ orgId: "org-1", description: "okta", ttlDays: 0 }, createdAt);

    // Action
    const expired = token.isExpired(new Date("2036-01-01T00:00:00Z"));

    // Assert
    expect(token.expiresAt).toBeNull();
    expect(expired).toBe(false);
  });

  test("should belong only to its own org", () => {
    // Setup
    const token = ScimToken.create({ orgId: "org-1", description: "okta", ttlDays: 30 }, createdAt);

    // Action
    const results = [token.belongsTo("org-1"), token.belongsTo("org-2")];

    // Assert
    expect(results).toEqual([true, false]);
  });
});
