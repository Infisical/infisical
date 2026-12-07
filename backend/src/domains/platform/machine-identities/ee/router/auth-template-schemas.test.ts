import { AuthTemplateMethod } from "../../ce/services/dependencies";
import { AUTH_TEMPLATE_FIELD_KEYS } from "../models/auth-template";
import {
  kubernetesTemplateFieldsBaseSchema,
  ldapTemplateFieldsSchema,
  oidcTemplateFieldsSchema,
  TEMPLATE_VALIDATION_MESSAGES,
  templateFieldsPatchSchema
} from "./auth-template-schemas";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ isDevelopmentMode: false, ALLOW_INTERNAL_IP_CONNECTIONS: false })
}));

const parseDiscoveryUrl = (oidcDiscoveryUrl: string) =>
  oidcTemplateFieldsSchema.safeParse({
    oidcDiscoveryUrl,
    boundIssuer: "https://issuer.example.com",
    boundAudiences: "https://github.com/acme"
  });

// The login flow builds the document URL by concatenation, so whatever a template stores has to survive having
// "/.well-known/openid-configuration" appended to it.
describe("oidcTemplateFieldsSchema.oidcDiscoveryUrl", () => {
  test("should strip trailing slashes so the appended suffix cannot double up the separator", () => {
    // Action
    const result = parseDiscoveryUrl("https://idp.example.com/realms/acme//");

    // Assert
    expect(result.success).toBe(true);
    expect(result.success && result.data.oidcDiscoveryUrl).toBe("https://idp.example.com/realms/acme");
  });

  test.each([
    ["https://idp.example.com/.well-known/openid-configuration"],
    ["https://idp.example.com/.well-known/openid-configuration/"]
  ])("should refuse an already-suffixed URL: %s", (url) => {
    // Action
    const result = parseDiscoveryUrl(url);

    // Assert
    expect(result.success).toBe(false);
    expect(result.success === false && result.error.issues[0].message).toContain("Infisical appends it automatically");
  });

  test.each([["https://idp.example.com?tenant=acme"], ["https://idp.example.com#acme"]])(
    "should refuse a URL whose suffix would land inside a query or fragment: %s",
    (url) => {
      // Action
      const result = parseDiscoveryUrl(url);

      // Assert
      expect(result.success).toBe(false);
      expect(result.success === false && result.error.issues[0].message).toContain("query string or fragment");
    }
  );

  test("should accept a plain issuer base unchanged", () => {
    // Action
    const result = parseDiscoveryUrl("https://idp.example.com/realms/acme");

    // Assert
    expect(result.success).toBe(true);
    expect(result.success && result.data.oidcDiscoveryUrl).toBe("https://idp.example.com/realms/acme");
  });
});

// The route cannot see the template's method, so the error must name the offending field.
describe("templateFieldsPatchSchema.safeParse", () => {
  test("should surface the OIDC discovery URL error for an OIDC-only patch", () => {
    // Action
    const result = templateFieldsPatchSchema.safeParse({
      oidcDiscoveryUrl: "https://idp.example.com/.well-known/openid-configuration"
    });

    // Assert
    expect(result.success).toBe(false);
    expect(result.success === false && result.error.issues).toEqual([
      expect.objectContaining({
        path: ["oidcDiscoveryUrl"],
        message: TEMPLATE_VALIDATION_MESSAGES.OIDC.DISCOVERY_URL_WELL_KNOWN_SUFFIX
      })
    ]);
  });

  test("should name the field for a bad Kubernetes value instead of calling the key unrecognized", () => {
    // Action
    const result = templateFieldsPatchSchema.safeParse({ tokenReviewMode: "bogus" });

    // Assert
    expect(result.success).toBe(false);
    expect(result.success === false && result.error.issues).toEqual([
      expect.objectContaining({ code: "invalid_enum_value", path: ["tokenReviewMode"] })
    ]);
  });

  test("should refuse a key that belongs to no auth method", () => {
    // Action
    const result = templateFieldsPatchSchema.safeParse({ bindDn: "cn=admin,dc=example,dc=com" });

    // Assert
    expect(result.success).toBe(false);
    expect(result.success === false && result.error.issues).toEqual([
      expect.objectContaining({ code: "unrecognized_keys", keys: ["bindDn"] })
    ]);
  });

  test("should apply the field normalizations to a partial patch", () => {
    // Action
    const result = templateFieldsPatchSchema.safeParse({ oidcDiscoveryUrl: "https://idp.example.com/realms/acme/" });

    // Assert
    expect(result.success).toBe(true);
    expect(result.success && result.data).toEqual({ oidcDiscoveryUrl: "https://idp.example.com/realms/acme" });
  });

  test("should leave method membership to the service", () => {
    // Action
    const result = templateFieldsPatchSchema.safeParse({
      url: "ldap://idp.example.com",
      oidcDiscoveryUrl: "https://idp.example.com"
    });

    // Assert
    expect(result.success).toBe(true);
  });
});

// The service checks a patch against AUTH_TEMPLATE_FIELD_KEYS, so a field the route accepts but the model does not
// list would be refused after validation passed.
describe("AUTH_TEMPLATE_FIELD_KEYS", () => {
  test.each([
    [AuthTemplateMethod.Ldap, ldapTemplateFieldsSchema.shape],
    [AuthTemplateMethod.Kubernetes, kubernetesTemplateFieldsBaseSchema.shape],
    [AuthTemplateMethod.Oidc, oidcTemplateFieldsSchema.shape]
  ])("should list exactly the fields the %s request schema accepts", (authMethod, shape) => {
    // Action
    const schemaKeys = Object.keys(shape).sort();

    // Assert
    expect([...AUTH_TEMPLATE_FIELD_KEYS[authMethod]].sort()).toEqual(schemaKeys);
  });
});
