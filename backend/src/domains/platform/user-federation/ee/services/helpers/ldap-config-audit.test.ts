import { describe, expect, test } from "vitest";

import { sanitizeLdapConfigAuditFields } from "./ldap-config-audit";

describe("sanitizeLdapConfigAuditFields", () => {
  test("should drop the credentials, path and query values of the server URL", () => {
    // Action
    const sanitized = sanitizeLdapConfigAuditFields({
      isActive: true,
      url: "ldaps://admin:secret@ldap.example.com/dc=example?token=abc"
    });

    // Assert
    expect(sanitized.isActive).toBe(true);
    expect(sanitized.url).not.toContain("secret");
    expect(sanitized.url).not.toContain("abc");
    expect(sanitized.url).toContain("ldap.example.com");
  });

  test("should leave fields without a URL as they are", () => {
    // Setup
    const fields = { isActive: false, searchBase: "dc=example" };

    // Action
    const sanitized = sanitizeLdapConfigAuditFields(fields);

    // Assert
    expect(sanitized).toBe(fields);
  });
});
