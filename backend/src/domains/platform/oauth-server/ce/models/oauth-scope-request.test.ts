import { RuleViolationError } from "@app/domains/lib/errors";
import { OauthScope } from "@app/lib/auth/oauth-scopes";

import { OauthScopeRequest } from "./oauth-scope-request";

describe("OauthScopeRequest.parse", () => {
  test("should split, trim and de-duplicate recognized scopes", () => {
    // Action
    const request = OauthScopeRequest.parse("  secrets:read   secrets:read ");

    // Assert
    expect(request.scopes).toEqual([OauthScope.SecretsRead]);
  });

  test("should keep the order the client asked in", () => {
    // Action
    const request = OauthScopeRequest.parse("secrets:write secrets:describe secrets:read");

    // Assert
    expect(request.scopes).toEqual([OauthScope.SecretsWrite, OauthScope.SecretsDescribe, OauthScope.SecretsRead]);
  });

  test.each([[undefined], [""], ["   "]])("should read %j as no scopes", (raw) => {
    expect(OauthScopeRequest.parse(raw).scopes).toEqual([]);
  });

  test("should not take a property of Object.prototype for a scope", () => {
    // Setup
    const request = OauthScopeRequest.parse("toString");

    // Assert
    expect(request.scopes).toEqual([]);
    expect(() => request.assertGrantable({ isBoundToMcp: true })).toThrow("Unsupported OAuth scope(s): toString");
  });
});

describe("OauthScopeRequest.assertGrantable", () => {
  test("should refuse every scope the catalog does not name, listing them", () => {
    // Setup
    const request = OauthScopeRequest.parse("secrets:read admin:everything other");

    // Action
    const assert = () => request.assertGrantable({ isBoundToMcp: true });

    // Assert
    expect(assert).toThrow(RuleViolationError);
    expect(assert).toThrow("Unsupported OAuth scope(s): admin:everything, other");
  });

  test("should grant the read scope to a token that is not bound to the MCP server", () => {
    expect(() => OauthScopeRequest.parse("secrets:read").assertGrantable({ isBoundToMcp: false })).not.toThrow();
  });

  test("should refuse scopes that serve only the MCP server to a token that is not bound to it", () => {
    // Setup
    const request = OauthScopeRequest.parse("secrets:read secrets:describe secrets:write");

    // Action
    const assert = () => request.assertGrantable({ isBoundToMcp: false });

    // Assert
    expect(assert).toThrow(RuleViolationError);
    expect(assert).toThrow(
      "The secrets:describe, secrets:write scope(s) can only be granted to clients of the Infisical MCP server."
    );
  });

  test("should refuse the Certificate Manager scopes to a token that is not bound to the MCP server", () => {
    // Action
    const assert = () =>
      OauthScopeRequest.parse("certificate-manager:read certificate-manager:write").assertGrantable({
        isBoundToMcp: false
      });

    // Assert
    expect(assert).toThrow(RuleViolationError);
    expect(assert).toThrow(
      "The certificate-manager:read, certificate-manager:write scope(s) can only be granted to clients of the Infisical MCP server."
    );
  });

  test("should refuse certificate-manager:write without certificate-manager:read", () => {
    // Action
    const assert = () =>
      OauthScopeRequest.parse("secrets:read certificate-manager:write").assertGrantable({ isBoundToMcp: true });

    // Assert
    expect(assert).toThrow(RuleViolationError);
    expect(assert).toThrow(
      "The certificate-manager:write scope can only be granted with certificate-manager:read. Request both for Certificate Manager Full Access."
    );
  });

  test("should grant every scope to a token bound to the MCP server", () => {
    expect(() =>
      OauthScopeRequest.parse("secrets:read secrets:describe secrets:write").assertGrantable({ isBoundToMcp: true })
    ).not.toThrow();
  });

  test("should name an unrecognized scope before an MCP-only one", () => {
    // Setup
    const request = OauthScopeRequest.parse("secrets:write nope");

    // Assert
    expect(() => request.assertGrantable({ isBoundToMcp: false })).toThrow("Unsupported OAuth scope(s): nope");
  });
});

describe("OauthScopeRequest.assertGrantsMcpAccess", () => {
  test("should refuse a request with no scope", () => {
    // Action
    const assert = () => OauthScopeRequest.parse(undefined).assertGrantsMcpAccess();

    // Assert
    expect(assert).toThrow(RuleViolationError);
    expect(assert).toThrow(
      "The Infisical MCP server needs at least one scope. Request secrets:describe, secrets:read or secrets:write for Secrets Management, or certificate-manager:read, alone or with certificate-manager:write, for Certificate Manager."
    );
  });

  test("should accept a request with one", () => {
    expect(() => OauthScopeRequest.parse("secrets:describe").assertGrantsMcpAccess()).not.toThrow();
  });
});

describe("OauthScopeRequest.describe", () => {
  test("should describe each granted scope for the consent screen", () => {
    // Setup
    const request = OauthScopeRequest.parse("secrets:read secrets:describe");

    // Assert
    expect(request.describe()).toEqual([
      {
        scope: OauthScope.SecretsRead,
        description:
          "Read secrets and their version history, folders, imports, insights, and audit logs, and list dynamic secrets"
      },
      {
        scope: OauthScope.SecretsDescribe,
        description:
          "See projects, environments, folders, secret imports, secrets and their version history, dynamic secrets, insights and audit logs, without secret values"
      }
    ]);
  });
});
