import { RuleViolationError } from "@app/domains/lib/errors";

import { assertEmailDomainOwned, isIdpAuthoritativeForDomain } from "./sso-sign-in";

const verifiedEmailDomains = (owned: { orgId: string; domain: string }[]) => {
  const isEmailDomainOwnedBy = vi.fn(async ({ email, orgId }: { email: string; orgId: string }) => {
    const domain = email.split("@")[1]?.toLowerCase().trim();
    return owned.some((record) => record.orgId === orgId && record.domain === domain);
  });
  return { isEmailDomainOwnedBy };
};

describe("assertEmailDomainOwned", () => {
  test("resolves when the org owns the domain", async () => {
    // Setup
    const domains = verifiedEmailDomains([{ orgId: "org-1", domain: "acme.com" }]);

    // Action
    const owned = await assertEmailDomainOwned(domains, { email: "Jane@ACME.com", orgId: "org-1" });

    // Assert
    expect(owned).toBe(true);
    expect(domains.isEmailDomainOwnedBy).toHaveBeenCalledWith({ email: "Jane@ACME.com", orgId: "org-1" });
  });

  test("refuses an address on a domain the org has not verified", async () => {
    // Setup
    const domains = verifiedEmailDomains([{ orgId: "org-1", domain: "acme.com" }]);

    // Action
    const result = assertEmailDomainOwned(domains, { email: "sam@gmail.com", orgId: "org-1" });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
  });

  test("refuses an address on a domain another org verified", async () => {
    // Setup
    const domains = verifiedEmailDomains([{ orgId: "org-1", domain: "acme.com" }]);

    // Action
    const result = assertEmailDomainOwned(domains, { email: "jane@acme.com", orgId: "org-2" });

    // Assert
    await expect(result).rejects.toThrow("is not a part of the accepted domains of the selected organization");
  });

  test("refuses an address with no domain part without looking it up", async () => {
    // Setup
    const domains = verifiedEmailDomains([{ orgId: "org-1", domain: "acme.com" }]);

    // Action
    const result = assertEmailDomainOwned(domains, { email: "jane", orgId: "org-1" });

    // Assert
    await expect(result).rejects.toThrow("Invalid email address");
    expect(domains.isEmailDomainOwnedBy).not.toHaveBeenCalled();
  });
});

describe("isIdpAuthoritativeForDomain", () => {
  test("is authoritative only when the org enforces SSO and owns the domain", () => {
    // Action
    const authoritative = isIdpAuthoritativeForDomain({ isAuthEnforced: true, domainOwned: true });

    // Assert
    expect(authoritative).toBe(true);
  });

  test.each([
    ["enforcement without the domain", { isAuthEnforced: true, domainOwned: undefined }],
    ["enforcement with a null domain", { isAuthEnforced: true, domainOwned: null }],
    ["the domain without enforcement", { isAuthEnforced: false, domainOwned: true }],
    ["the domain with enforcement unset", { isAuthEnforced: null, domainOwned: true }],
    ["neither", { isAuthEnforced: false, domainOwned: undefined }]
  ] as const)("is not authoritative with %s", (_label, input) => {
    // Action
    const authoritative = isIdpAuthoritativeForDomain(input);

    // Assert
    expect(authoritative).toBe(false);
  });
});
