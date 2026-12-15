import { oidcSettings } from "../testing/oidc-config-store-contract";
import { OidcConfig } from "./oidc-config";

const usedConfig = (overrides = {}) => {
  const config = OidcConfig.create({ orgId: "org-1", ...oidcSettings(overrides) });
  config.recordUse(new Date("2026-01-01T00:00:00Z"));
  return config;
};

describe("OidcConfig", () => {
  test("should manage group memberships only while active and asked to", () => {
    // Action
    const managing = OidcConfig.create({ orgId: "org-1", ...oidcSettings({ manageGroupMemberships: true }) });
    const inactive = OidcConfig.create({
      orgId: "org-1",
      ...oidcSettings({ manageGroupMemberships: true, isActive: false })
    });

    // Assert
    expect(managing.managesGroupMemberships).toBe(true);
    expect(inactive.managesGroupMemberships).toBe(false);
  });

  test("should allow any email without allowed domains, and only listed domains with them", () => {
    // Setup
    const open = OidcConfig.create({ orgId: "org-1", ...oidcSettings({ allowedEmailDomains: null }) });
    const restricted = OidcConfig.create({ orgId: "org-1", ...oidcSettings({ allowedEmailDomains: "example.com" }) });

    // Action
    const results = [
      open.allowsEmail("a@other.com"),
      restricted.allowsEmail("a@example.com"),
      restricted.allowsEmail("a@other.com")
    ];

    // Assert
    expect(results).toEqual([true, true, false]);
  });

  test("should keep the last use when domains are only reordered or MFA settings change", () => {
    // Setup
    const config = usedConfig({ allowedEmailDomains: "a.com, b.com" });

    // Action
    const result = config.reconfigure(
      { allowedEmailDomains: "b.com,a.com", mfaClaimName: "acr" },
      { secretsChanged: false }
    );

    // Assert
    expect(result).toEqual({ connectionChanged: false, enforcementMustBeDisabled: false });
    expect(config.hasBeenUsed).toBe(true);
  });

  test.each([
    ["a new client secret", {}, true],
    ["a new issuer", { issuer: "https://other.example.com" }, false],
    ["another allowed domain", { allowedEmailDomains: "example.com, other.com" }, false],
    ["a new scope to request", { additionalScopes: ["groups"] }, false]
  ])("should reset the last use and lift enforcement for %s", (_case, patch, secretsChanged) => {
    // Setup
    const config = usedConfig();

    // Action
    const result = config.reconfigure(patch, { secretsChanged });

    // Assert
    expect(result).toEqual({ connectionChanged: true, enforcementMustBeDisabled: true });
    expect(config.hasBeenUsed).toBe(false);
    expect(config.isLastUsedReset).toBe(true);
  });

  test("should request the base scopes plus the admin's, trimmed and without duplicates", () => {
    // Action
    const plain = OidcConfig.create({ orgId: "org-1", ...oidcSettings() });
    const extended = OidcConfig.create({
      orgId: "org-1",
      ...oidcSettings({ additionalScopes: [" groups ", "openid", "groups", "offline_access"] })
    });

    // Assert
    expect(plain.scope).toBe("profile email openid");
    expect(extended.scope).toBe("profile email openid groups offline_access");
    expect(extended.toJSON().additionalScopes).toEqual(["groups", "offline_access"]);
    expect(plain.toJSON()).toMatchObject({
      trustAssertedEmails: false,
      groupsClaimName: "groups",
      additionalScopes: null
    });
  });

  test("should keep the last use when the trust, the groups claim or the order of the scopes change", () => {
    // Setup
    const config = usedConfig({ additionalScopes: ["groups", "offline_access"] });

    // Action
    const result = config.reconfigure(
      {
        trustAssertedEmails: true,
        groupsClaimName: "memberof",
        additionalScopes: ["offline_access", "groups", "email"]
      },
      { secretsChanged: false }
    );

    // Assert
    expect(result).toEqual({ connectionChanged: false, enforcementMustBeDisabled: false });
    expect(config.hasBeenUsed).toBe(true);
    expect(config.groupsClaim).toBe("memberof");
  });

  test("should trust the IdP's emails, and so send no codes, only where the instance allows it", () => {
    // Setup
    const trusting = OidcConfig.create({ orgId: "org-1", ...oidcSettings({ trustAssertedEmails: true }) });
    const inactive = OidcConfig.create({ orgId: "org-1", ...oidcSettings({ isActive: false }) });

    // Action
    const results = [
      trusting.trustsAssertedEmails(true),
      trusting.sendsVerificationCodes(true),
      trusting.trustsAssertedEmails(false),
      trusting.sendsVerificationCodes(false),
      inactive.sendsVerificationCodes(true)
    ];

    // Assert
    expect(results).toEqual([true, false, false, true, false]);
  });
});
