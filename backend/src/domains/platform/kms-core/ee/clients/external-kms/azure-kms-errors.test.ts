import { inspect } from "node:util";

import { AxiosError, AxiosHeaders, InternalAxiosRequestConfig, isAxiosError } from "axios";
import { describe, expect, test } from "vitest";

import {
  DependencyTimeoutError,
  DomainError,
  ExternalSystemError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { PRIVATE_ADDRESS_REFUSED_MESSAGE } from "@app/lib/validator";

import {
  AzureKmsFailure,
  EXTERNAL_KMS_REFUSED_ERROR_NAME,
  isRefusedSignIn,
  scrubUpstreamText,
  signInFailureHoldMs,
  TAzureKmsErrorContext,
  TAzureKmsFailureDetail,
  TAzureKmsFailureReason,
  toAzureKmsDomainError,
  toEntraFailure,
  toVaultFailure
} from "./azure-kms-errors";

const CLIENT_SECRET = "Abc8Q.fake-client_secret-Value.x9Zt4";
const ACCESS_TOKEN = "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.fake-access-token-payload.fake-signature";
const SECRETS = [ACCESS_TOKEN, CLIENT_SECRET];

const TRACE_ID = "0000aaaa-11bb-cccc-dd22-eeeeee333333";
const CORRELATION_ID = "aaaa0000-bb11-2222-33cc-444444dddddd";
const VAULT_REQUEST_ID = "3d4c5b6a-7f8e-4d9c-8b7a-6f5e4d3c2b1a";
const KEY_VERSION = "0698c2156c1a4e1da5b6bab6f6422fd6";

const CONTEXT: TAzureKmsErrorContext = {
  operation: "unwrap",
  audience: "admin",
  vaultHost: "contoso-prod.vault.azure.net",
  keyName: "project-wrapping-key",
  tenantId: "8f2b6c1e-3d4a-4b5c-9e6f-7a8b9c0d1e2f",
  clientId: "1c9d4e7a-52b3-4f60-8a1d-6e5f4c3b2a10",
  kmsId: "0d5c1a52-7b1e-4c3f-9a44-2f6f0c7d9e11"
};

// What axios holds for a failed call: the bearer token in the headers and the client secret in the form body.
const sentRequest = (): InternalAxiosRequestConfig => ({
  url: "https://contoso-prod.vault.azure.net/keys/project-wrapping-key/wrapkey",
  method: "post",
  headers: new AxiosHeaders({ Authorization: `Bearer ${ACCESS_TOKEN}` }),
  data: new URLSearchParams({ grant_type: "client_credentials", client_secret: CLIENT_SECRET }).toString()
});

const httpError = (status: number, data?: unknown, headers: Record<string, string> = {}) => {
  const config = sentRequest();
  return new AxiosError(
    `Request failed with status code ${status}`,
    status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
    config,
    {},
    { status, statusText: "", headers: new AxiosHeaders(headers), config, data }
  );
};

const networkError = (code: string, message: string = code) => new AxiosError(message, code, sentRequest(), {});

const systemError = (code: string) =>
  Object.assign(new Error(`getaddrinfo ${code} contoso-prod.vault.azure.net`), { code });

const entraBody = (error: string, aadsts?: string, sentence = "The sign-in was refused.") => ({
  error,
  error_description: `${aadsts ? `${aadsts}: ` : ""}${sentence}\r\nTrace ID: ${TRACE_ID}\r\nCorrelation ID: ${CORRELATION_ID}\r\nTimestamp: 2016-01-09 02:02:12Z`,
  error_codes: [70011],
  timestamp: "2016-01-09 02:02:12Z",
  trace_id: TRACE_ID,
  correlation_id: CORRELATION_ID
});

const vaultBody = (code: string, message: string, innerCode?: string) => ({
  error: { code, message, innererror: innerCode ? { code: innerCode } : null }
});

const expectNoCredentials = (value: unknown) => {
  const printed = inspect(value, { depth: 10 });
  SECRETS.forEach((secret) => expect(printed).not.toContain(secret));
};

describe("scrubUpstreamText", () => {
  test.each([
    ["a CRLF", "AADSTS70011: The scope is not valid.\r\nTrace ID: 0000aaaa\r\nCorrelation ID: aaaa0000"],
    ["a line feed", "AADSTS70011: The scope is not valid.\nTrace ID: 0000aaaa\nCorrelation ID: aaaa0000"],
    ["a carriage return", "AADSTS70011: The scope is not valid.\rTrace ID: 0000aaaa"]
  ])("should keep only the first line of a text broken by %s", (_name, text) => {
    // Action
    const line = scrubUpstreamText(text, []);

    // Assert
    expect(line).toBe("AADSTS70011: The scope is not valid.");
  });

  test("should replace control characters with spaces", () => {
    // Action
    const line = scrubUpstreamText("a\tb\u0000c\u001bd\u007fe\u0085f\u009fg", []);

    // Assert
    expect(line).toBe("a b c d e f g");
  });

  test("should trim the line", () => {
    // Action
    const line = scrubUpstreamText("  \tForbidden  \r\n", []);

    // Assert
    expect(line).toBe("Forbidden");
  });

  test("should cut a line longer than 300 characters", () => {
    // Action
    const line = scrubUpstreamText("x".repeat(301), []);

    // Assert
    expect(line).toBe(`${"x".repeat(300)}...`);
  });

  test("should keep a line of 300 characters whole", () => {
    // Action
    const line = scrubUpstreamText("x".repeat(300), []);

    // Assert
    expect(line).toBe("x".repeat(300));
  });

  test("should redact every occurrence of every secret", () => {
    // Action
    const line = scrubUpstreamText(
      `token ${ACCESS_TOKEN} and secret ${CLIENT_SECRET}, again ${CLIENT_SECRET}`,
      SECRETS
    );

    // Assert
    expect(line).toBe("token [REDACTED] and secret [REDACTED], again [REDACTED]");
  });

  test("should redact a secret before cutting, so no part of it is left at the cut", () => {
    // Action
    const line = scrubUpstreamText(`${"x".repeat(290)}${CLIENT_SECRET} tail`, SECRETS);

    // Assert
    expect(line).toBe(`${"x".repeat(290)}[REDACTED]...`);
  });

  test("should ignore an empty secret", () => {
    // Action
    const line = scrubUpstreamText("Forbidden", ["", CLIENT_SECRET]);

    // Assert
    expect(line).toBe("Forbidden");
  });

  test.each([[undefined], [null], [403], [{ message: "Forbidden" }], [["Forbidden"]], [true]])(
    "should give nothing for %j, which is not text",
    (value) => {
      // Action + Assert
      expect(scrubUpstreamText(value, SECRETS)).toBeUndefined();
    }
  );

  test.each([[""], ["   "], ["\r\nsecond line"], ["\u0000\u0001"]])(
    "should give nothing for %j, whose first line is empty",
    (value) => {
      // Action + Assert
      expect(scrubUpstreamText(value, SECRETS)).toBeUndefined();
    }
  );
});

describe("toEntraFailure", () => {
  test("should be given errors that carry the credentials", () => {
    // Action
    const printed = inspect(httpError(401, entraBody("invalid_client")), { depth: 10 });

    // Assert
    expect(printed).toContain(ACCESS_TOKEN);
    expect(printed).toContain(CLIENT_SECRET);
  });

  test.each<[string, number, unknown, TAzureKmsFailureReason]>([
    ["an expired client secret", 401, entraBody("invalid_client", "AADSTS7000222"), "secret-expired"],
    ["a wrong client secret", 401, entraBody("invalid_client", "AADSTS7000215"), "secret-invalid"],
    ["an unknown app", 400, entraBody("unauthorized_client", "AADSTS700016"), "app-not-found"],
    ["an unknown tenant", 400, entraBody("invalid_request", "AADSTS90002"), "tenant-not-found"],
    [
      "invalid_client with a code it has no wording for",
      401,
      entraBody("invalid_client", "AADSTS7000229"),
      "credential-refused"
    ],
    ["invalid_client with no code", 401, entraBody("invalid_client"), "credential-refused"],
    ["unauthorized_client", 400, entraBody("unauthorized_client"), "credential-refused"],
    ["invalid_request", 400, entraBody("invalid_request"), "credential-refused"],
    ["invalid_grant", 400, entraBody("invalid_grant", "AADSTS53003"), "credential-refused"],
    ["invalid_resource", 400, entraBody("invalid_resource", "AADSTS500011"), "credential-refused"],
    ["invalid_scope", 400, entraBody("invalid_scope", "AADSTS70011"), "credential-refused"],
    ["access_denied", 403, entraBody("access_denied"), "credential-refused"],
    ["temporarily_unavailable", 400, entraBody("temporarily_unavailable"), "entra-unavailable"],
    ["server_error", 400, entraBody("server_error"), "entra-unavailable"],
    ["an error it does not know", 400, entraBody("interaction_required", "AADSTS50076"), "entra-unavailable"],
    ["a transient code under a refusal", 400, entraBody("invalid_client", "AADSTS90033"), "entra-unavailable"],
    ["a 500", 500, entraBody("server_error"), "entra-unavailable"],
    ["a 503 that names a refusal", 503, entraBody("invalid_client", "AADSTS7000215"), "entra-unavailable"],
    ["a 429", 429, undefined, "entra-throttled"],
    ["a 429 that names a refusal", 429, entraBody("invalid_client", "AADSTS7000215"), "entra-throttled"],
    ["the loop detection code", 400, entraBody("invalid_grant", "AADSTS50196"), "entra-throttled"],
    ["the too many requests code", 400, entraBody("invalid_request", "AADSTS90055"), "entra-throttled"],
    ["an HTML page", 400, "<html><body>Bad Request</body></html>", "entra-unavailable"],
    ["an empty body", 401, "", "entra-unavailable"],
    ["no body", 401, undefined, "entra-unavailable"],
    ["a body that is not an object", 400, 42, "entra-unavailable"]
  ])("should read %s", (_name, status, body, reason) => {
    // Action
    const failure = toEntraFailure(httpError(status, body), SECRETS);

    // Assert
    expect(failure.reason).toBe(reason);
    expect(failure.detail.status).toBe(status);
    expectNoCredentials(failure);
  });

  test.each<[string, string, string, TAzureKmsFailureReason]>([
    ["under a refusal", "invalid_client", "AADSTS7000229", "credential-refused"],
    ["one digit short of a code it knows", "invalid_client", "AADSTS700021", "credential-refused"],
    ["one digit past a code it knows", "unauthorized_client", "AADSTS7000160", "credential-refused"],
    ["made of zeros", "invalid_request", "AADSTS0", "credential-refused"],
    ["under an error it does not know", "interaction_required", "AADSTS50076", "entra-unavailable"]
  ])("should go by the OAuth error when the AADSTS code is not one it knows, %s", (_name, error, aadsts, reason) => {
    // Action
    const failure = toEntraFailure(httpError(400, entraBody(error, aadsts)), SECRETS);

    // Assert
    expect(failure.reason).toBe(reason);
    expect(failure.detail.innerCode).toBe(aadsts);
  });

  test("should keep the codes, the trace IDs and the first line of what Entra said", () => {
    // Setup
    const body = entraBody("invalid_client", "AADSTS7000215", "Invalid client secret provided.");

    // Action
    const failure = toEntraFailure(httpError(401, body, { "retry-after": "7" }), SECRETS);

    // Assert
    expect(failure.detail).toEqual({
      status: 401,
      code: "invalid_client",
      innerCode: "AADSTS7000215",
      requestId: TRACE_ID,
      correlationId: CORRELATION_ID,
      upstreamMessage: "AADSTS7000215: Invalid client secret provided.",
      retryAfterSeconds: 7
    });
  });

  test("should redact credentials Entra repeats in its description", () => {
    // Setup
    const body = entraBody("invalid_client", "AADSTS7000215", `The secret '${CLIENT_SECRET}' is not valid.`);

    // Action
    const failure = toEntraFailure(httpError(401, body), SECRETS);

    // Assert
    expect(failure.detail.upstreamMessage).toBe("AADSTS7000215: The secret '[REDACTED]' is not valid.");
    expectNoCredentials(failure);
  });

  test("should drop codes and IDs that repeat a credential or are not identifiers", () => {
    // Setup
    const body = {
      error: CLIENT_SECRET,
      error_description: "The sign-in was refused.",
      trace_id: `trace ${ACCESS_TOKEN}`,
      correlation_id: "a sentence, not an identifier"
    };

    // Action
    const failure = toEntraFailure(httpError(400, body), SECRETS);

    // Assert
    expect(failure.detail.code).toBeUndefined();
    expect(failure.detail.requestId).toBeUndefined();
    expect(failure.detail.correlationId).toBeUndefined();
    expectNoCredentials(failure);
  });

  test.each([
    ["a number of seconds", "30", 30],
    ["a date", "Wed, 21 Oct 2026 07:28:00 GMT", undefined],
    ["zero", "0", undefined],
    ["a negative number", "-5", undefined]
  ])("should read a Retry-After that is %s", (_name, header, retryAfterSeconds) => {
    // Action
    const failure = toEntraFailure(httpError(429, undefined, { "retry-after": header }), SECRETS);

    // Assert
    expect(failure.detail.retryAfterSeconds).toBe(retryAfterSeconds);
  });

  test.each([["ECONNABORTED"], ["ETIMEDOUT"], ["ERR_CANCELED"]])(
    "should read %s with no response as a timeout",
    (code) => {
      // Action
      const failure = toEntraFailure(networkError(code), SECRETS);

      // Assert
      expect(failure.reason).toBe("timeout");
      expectNoCredentials(failure);
    }
  );

  test.each([["ECONNRESET"], ["ECONNREFUSED"], ["ENOTFOUND"], ["EAI_AGAIN"], ["ERR_NETWORK"]])(
    "should read %s with no response as Entra being unreachable",
    (code) => {
      // Action
      const failure = toEntraFailure(networkError(code), SECRETS);

      // Assert
      expect(failure.reason).toBe("entra-unreachable");
      expectNoCredentials(failure);
    }
  );

  test.each([
    ["an error that is not from the HTTP client", new TypeError("Cannot read properties of undefined")],
    ["a thrown string", "boom"],
    ["nothing", undefined]
  ])("should read %s as unexpected", (_name, thrown) => {
    // Action
    const failure = toEntraFailure(thrown, SECRETS);

    // Assert
    expect(failure.reason).toBe("unexpected");
  });

  test("should return a failure it is given as it is", () => {
    // Setup
    const failure = new AzureKmsFailure("entra-unavailable");

    // Action + Assert
    expect(toEntraFailure(failure, SECRETS)).toBe(failure);
  });
});

describe("toVaultFailure", () => {
  test.each<[string, number, unknown, TAzureKmsFailureReason]>([
    ["a 401", 401, vaultBody("Unauthorized", "AKV10032: Invalid issuer."), "vault-token-rejected"],
    ["a 403 by RBAC", 403, vaultBody("Forbidden", "Caller is not authorized.", "ForbiddenByRbac"), "vault-permission"],
    [
      "a 403 by policy",
      403,
      vaultBody("Forbidden", "Caller is not authorized.", "ForbiddenByPolicy"),
      "vault-permission"
    ],
    [
      "a 403 by access policy",
      403,
      vaultBody("Forbidden", "No wrapKey permission.", "AccessDenied"),
      "vault-permission"
    ],
    [
      "a 403 by the firewall",
      403,
      vaultBody("Forbidden", "Client address is not authorized.", "ForbiddenByFirewall"),
      "vault-firewall"
    ],
    [
      "a 403 by the connection",
      403,
      vaultBody("Forbidden", "Public network access is disabled.", "ForbiddenByConnection"),
      "vault-public-access-disabled"
    ],
    [
      "a 403 for a disabled version",
      403,
      vaultBody("Forbidden", "Operation unwrapKey is not allowed on a disabled key.", "KeyDisabled"),
      "key-disabled"
    ],
    [
      "a 403 for an expired version",
      403,
      vaultBody("Forbidden", "Operation wrapKey is not allowed on an expired key.", "KeyExpired"),
      "key-expired"
    ],
    [
      "a 403 for a version that is not active yet",
      403,
      vaultBody(
        "Forbidden",
        "Operation wrapKey is not allowed because the 'not before' constraint on this key is not met.",
        "KeyNotYetValid"
      ),
      "key-not-yet-valid"
    ],
    [
      "a 403 for an operation the key does not permit",
      403,
      vaultBody("Forbidden", "Operation wrapKey is not permitted on this key.", "KeyOperationForbidden"),
      "key-operations"
    ],
    [
      "a 403 with an inner code it does not know",
      403,
      vaultBody("Forbidden", "Operation wrapKey is not allowed.", "KeyReleasePolicyNotMet"),
      "vault-forbidden"
    ],
    [
      "a 403 with no inner code",
      403,
      vaultBody("Forbidden", "Operation unwrapKey is not permitted on this key."),
      "vault-forbidden"
    ],
    [
      "a 404",
      404,
      vaultBody("KeyNotFound", "A key with (name/id) x was not found in this key vault."),
      "key-not-found"
    ],
    ["a 400", 400, vaultBody("BadParameter", "The parameter is incorrect.\r\n"), "vault-bad-request"],
    [
      "a 400 that carries the inner code of a 403",
      400,
      vaultBody("BadParameter", "The parameter is incorrect.", "KeyDisabled"),
      "vault-bad-request"
    ],
    ["a 409", 409, vaultBody("Conflict", "The key is being recovered."), "vault-bad-request"],
    [
      "a 429",
      429,
      vaultBody("Throttled", "Request was not processed because too many requests were received."),
      "vault-throttled"
    ],
    ["a 500", 500, vaultBody("InternalServerError", "An internal error occurred."), "vault-unavailable"],
    ["a 503", 503, vaultBody("ServiceUnavailable", "The service is unavailable."), "vault-unavailable"],
    ["an HTML page from a gateway", 502, "<html><body>Bad Gateway</body></html>", "vault-unavailable"],
    ["an HTML page on a 403", 403, "<html><body>Forbidden</body></html>", "vault-forbidden"],
    ["an empty body", 403, "", "vault-forbidden"],
    ["no body", 404, undefined, "key-not-found"],
    ["an error that is text, not an object", 403, { error: "Forbidden" }, "vault-forbidden"],
    [
      "an inner error that is text",
      403,
      { error: { code: "Forbidden", innererror: "ForbiddenByFirewall" } },
      "vault-forbidden"
    ],
    ["a status that is not an error", 302, undefined, "unexpected-response"]
  ])("should read %s", (_name, status, body, reason) => {
    // Action
    const failure = toVaultFailure(httpError(status, body), SECRETS, KEY_VERSION);

    // Assert
    expect(failure.reason).toBe(reason);
    expect(failure.detail.status).toBe(status);
    expect(failure.detail.keyVersion).toBe(KEY_VERSION);
    expectNoCredentials(failure);
  });

  test("should keep the codes, the request ID and the first line of what the vault said", () => {
    // Setup
    const body = vaultBody("Forbidden", "Caller is not authorized.\r\nAction: 'wrap/action'", "ForbiddenByRbac");
    const headers = { "x-ms-request-id": VAULT_REQUEST_ID };

    // Action
    const failure = toVaultFailure(httpError(403, body, headers), SECRETS, KEY_VERSION);

    // Assert
    expect(failure.detail).toEqual({
      status: 403,
      code: "Forbidden",
      innerCode: "ForbiddenByRbac",
      requestId: VAULT_REQUEST_ID,
      upstreamMessage: "Caller is not authorized.",
      keyVersion: KEY_VERSION
    });
  });

  test("should redact credentials the vault repeats in its message", () => {
    // Setup
    const body = vaultBody("Unauthorized", `The token '${ACCESS_TOKEN}' is not valid.`);

    // Action
    const failure = toVaultFailure(httpError(401, body), SECRETS);

    // Assert
    expect(failure.detail.upstreamMessage).toBe("The token '[REDACTED]' is not valid.");
    expectNoCredentials(failure);
  });

  test("should drop codes and IDs that repeat a credential or are not identifiers", () => {
    // Setup
    const body = { error: { code: ACCESS_TOKEN, message: "Forbidden", innererror: { code: "not an identifier" } } };
    const headers = { "x-ms-request-id": `Bearer ${ACCESS_TOKEN}` };

    // Action
    const failure = toVaultFailure(httpError(403, body, headers), SECRETS);

    // Assert
    expect(failure.reason).toBe("vault-forbidden");
    expect(failure.detail.code).toBeUndefined();
    expect(failure.detail.innerCode).toBeUndefined();
    expect(failure.detail.requestId).toBeUndefined();
    expectNoCredentials(failure);
  });

  test.each([["ECONNABORTED"], ["ETIMEDOUT"], ["ERR_CANCELED"]])(
    "should read %s with no response as a timeout",
    (code) => {
      // Action
      const failure = toVaultFailure(networkError(code), SECRETS, KEY_VERSION);

      // Assert
      expect(failure.reason).toBe("timeout");
      expect(failure.detail).toEqual({ keyVersion: KEY_VERSION });
      expectNoCredentials(failure);
    }
  );

  test.each<[string, unknown, TAzureKmsFailureReason]>(
    [
      ["a host the HTTP client could not find", networkError("ENOTFOUND"), "vault-not-found"],
      ["a host the DNS lookup could not find", systemError("ENOTFOUND"), "vault-not-found"],
      [
        "a host that resolves to no address",
        new Error("Could not resolve hostname to any IP address"),
        "vault-not-found"
      ],
      ["a DNS lookup that failed for now", systemError("EAI_AGAIN"), "vault-unreachable"],
      ["a DNS lookup the HTTP client failed for now", networkError("EAI_AGAIN"), "vault-unreachable"],
      ["a reset connection", networkError("ECONNRESET"), "vault-unreachable"],
      ["a refused connection", networkError("ECONNREFUSED"), "vault-unreachable"],
      ["a private address", new Error(PRIVATE_ADDRESS_REFUSED_MESSAGE), "vault-private-address"],
      [
        "an error it does not know",
        new Error("URLs with user credentials (e.g., user:pass@) are not allowed"),
        "unexpected"
      ],
      ["a system error it does not know", systemError("ECONNRESET"), "unexpected"],
      ["a thrown string", "boom"],
      ["a thrown object", { code: "ENOTFOUND" }],
      ["nothing", undefined]
    ].map(
      ([name, thrown, reason]) => [name, thrown, reason ?? "unexpected"] as [string, unknown, TAzureKmsFailureReason]
    )
  )("should read %s", (_name, thrown, reason) => {
    // Action
    const failure = toVaultFailure(thrown, SECRETS, KEY_VERSION);

    // Assert
    expect(failure.reason).toBe(reason);
    expect(failure.detail).toEqual({ keyVersion: KEY_VERSION });
  });

  // Names every object inherits: a lookup that found them would hand back a function instead of a reason.
  test.each([["constructor"], ["toString"], ["valueOf"], ["hasOwnProperty"], ["__proto__"]])(
    "should read a 403 whose inner code is %s as a refusal it has no wording for, and word it for both audiences",
    (innerCode) => {
      // Setup
      const error = httpError(403, vaultBody("Forbidden", "Caller is not authorized.", innerCode), {
        "x-ms-request-id": VAULT_REQUEST_ID
      });

      // Action
      const failure = toVaultFailure(error, SECRETS, KEY_VERSION);
      const forAdmin = toAzureKmsDomainError(failure, CONTEXT);
      const forReader = toAzureKmsDomainError(failure, { ...CONTEXT, audience: "reader" });

      // Assert
      expect(failure.reason).toBe("vault-forbidden");
      expect(failure.detail.innerCode).toBe(innerCode);
      expect(forAdmin.constructor).toBe(RuleViolationError);
      expect(forAdmin.message).toBe(
        `Azure Key Vault '${CONTEXT.vaultHost}' refused to unwrap with version '${KEY_VERSION}' of key '${CONTEXT.keyName}'. Check that the key version is enabled and not expired, that the key allows the wrapKey and unwrapKey operations, that the vault's firewall allows Infisical, and that Azure app '${CONTEXT.clientId}' holds the Key Vault Crypto Service Encryption User role. Azure said: "Caller is not authorized."`
      );
      expect(forReader.constructor).toBe(StateConflictError);
      expect(forReader.name).toBe(EXTERNAL_KMS_REFUSED_ERROR_NAME);
      expect(forReader.message).toBe(
        `Azure Key Vault could not unwrap this project's encryption key: Azure Key Vault refused the request. An organization admin must check the external KMS with ID '${CONTEXT.kmsId}' under Organization Settings > Encryption. (Azure error Forbidden / ${innerCode}, key version ${KEY_VERSION}, request ID ${VAULT_REQUEST_ID})`
      );
    }
  );
});

type TExpectedError = typeof RuleViolationError | typeof ExternalSystemError | typeof DependencyTimeoutError;

// Who is told what, for every reason: refused (the caller's to fix), unavailable, or out of time.
const OUTCOMES: Record<TAzureKmsFailureReason, "refused" | "unavailable" | "timeout"> = {
  "secret-expired": "refused",
  "secret-invalid": "refused",
  "app-not-found": "refused",
  "tenant-not-found": "refused",
  "credential-refused": "refused",
  "entra-throttled": "unavailable",
  "entra-unavailable": "unavailable",
  "entra-unreachable": "unavailable",
  "vault-token-rejected": "refused",
  "vault-firewall": "refused",
  "vault-public-access-disabled": "refused",
  "vault-permission": "refused",
  "vault-forbidden": "refused",
  "key-not-found": "refused",
  "key-type": "refused",
  "key-managed": "refused",
  "key-disabled": "refused",
  "key-operations": "refused",
  "key-expired": "refused",
  "key-not-yet-valid": "refused",
  "vault-bad-request": "refused",
  "vault-throttled": "unavailable",
  "vault-unavailable": "unavailable",
  "vault-not-found": "refused",
  "vault-unreachable": "unavailable",
  "vault-private-address": "refused",
  timeout: "timeout",
  "unexpected-response": "unavailable",
  unexpected: "unavailable"
};

const REASONS = Object.keys(OUTCOMES) as TAzureKmsFailureReason[];

const DETAIL: TAzureKmsFailureDetail = {
  status: 403,
  code: "Forbidden",
  innerCode: "ForbiddenByRbac",
  requestId: VAULT_REQUEST_ID,
  upstreamMessage: "Caller is not authorized to perform action on resource.",
  keyVersion: KEY_VERSION,
  keyExpiredAt: new Date("2026-03-04T05:06:07Z")
};

describe("toAzureKmsDomainError", () => {
  test.each(REASONS)("should tell an admin about %s with the right kind of error", (reason) => {
    // Setup
    const expected: Record<string, TExpectedError> = {
      refused: RuleViolationError,
      unavailable: ExternalSystemError,
      timeout: DependencyTimeoutError
    };

    // Action
    const error = toAzureKmsDomainError(new AzureKmsFailure(reason, DETAIL), CONTEXT);

    // Assert
    expect(error.constructor).toBe(expected[OUTCOMES[reason]]);
    expect(error.hasDefaultName).toBe(true);
    expect(error.message).toContain('Azure said: "Caller is not authorized to perform action on resource."');
  });

  test.each(REASONS)("should tell a reader about %s with the right kind of error", (reason) => {
    // Setup
    const refusedAtUseTime = OUTCOMES[reason] === "refused" && reason !== "vault-not-found";
    const expected = OUTCOMES[reason] === "timeout" ? DependencyTimeoutError : ExternalSystemError;

    // Action
    const error = toAzureKmsDomainError(new AzureKmsFailure(reason, DETAIL), { ...CONTEXT, audience: "reader" });

    // Assert
    expect(error.constructor).toBe(refusedAtUseTime ? StateConflictError : expected);
    expect(error.name).toBe(refusedAtUseTime ? EXTERNAL_KMS_REFUSED_ERROR_NAME : expected.name);
    expect(error.hasDefaultName).toBe(!refusedAtUseTime);
  });

  test.each(REASONS)("should tell a reader about %s without naming the vault, the key or the app", (reason) => {
    // Action
    const error = toAzureKmsDomainError(new AzureKmsFailure(reason, DETAIL), { ...CONTEXT, audience: "reader" });

    // Assert
    [CONTEXT.vaultHost, "contoso-prod", CONTEXT.keyName, CONTEXT.tenantId, CONTEXT.clientId, "Caller is not"].forEach(
      (hidden) => expect(error.message).not.toContain(hidden)
    );
    expect(error.message).toContain("Azure Key Vault could not unwrap this project's encryption key: ");
    expect(error.message).toContain(
      `(Azure error Forbidden / ForbiddenByRbac, key version ${KEY_VERSION}, request ID ${VAULT_REQUEST_ID})`
    );
  });

  test.each(REASONS.filter((reason) => reason !== "vault-private-address"))(
    "should tell a reader which external KMS to have checked about %s",
    (reason) => {
      // Action
      const error = toAzureKmsDomainError(new AzureKmsFailure(reason), { ...CONTEXT, audience: "reader" });

      // Assert
      expect(error.message).toContain(
        `the external KMS with ID '${CONTEXT.kmsId}' under Organization Settings > Encryption.`
      );
      expect(error.message.startsWith("Azure Key Vault could not unwrap this project's encryption key: ")).toBe(true);
      expect(error.message).not.toContain("(");
    }
  );

  test("should tell a reader that a private address is for an instance administrator to allow", () => {
    // Action
    const error = toAzureKmsDomainError(new AzureKmsFailure("vault-private-address"), {
      ...CONTEXT,
      audience: "reader",
      operation: "wrap"
    });

    // Assert
    expect(error.message).toBe(
      "Azure Key Vault could not wrap this project's encryption key: the vault resolves to a private address, which this Infisical instance does not connect to. An instance administrator must set EXTERNAL_KMS_ALLOW_INTERNAL_IP to true to use a vault's private endpoint."
    );
  });

  test("should tell a reader to try again when waiting can fix it", () => {
    // Action
    const error = toAzureKmsDomainError(new AzureKmsFailure("vault-throttled", { status: 429, code: "Throttled" }), {
      ...CONTEXT,
      audience: "reader"
    });

    // Assert
    expect(error.message).toBe(
      `Azure Key Vault could not unwrap this project's encryption key: Azure Key Vault is throttling requests to the vault. Try again shortly. If it continues, an organization admin should check the external KMS with ID '${CONTEXT.kmsId}' under Organization Settings > Encryption. (Azure error Throttled)`
    );
  });

  test("should tell a reader of a refusal that an organization admin must act", () => {
    // Action
    const error = toAzureKmsDomainError(
      new AzureKmsFailure("secret-expired", { status: 401, code: "invalid_client", innerCode: "AADSTS7000222" }),
      { ...CONTEXT, audience: "reader", operation: "wrap" }
    );

    // Assert
    expect(error.message).toBe(
      `Azure Key Vault could not wrap this project's encryption key: the client secret Infisical signs in to Azure with has expired. An organization admin must check the external KMS with ID '${CONTEXT.kmsId}' under Organization Settings > Encryption. (Azure error invalid_client / AADSTS7000222)`
    );
  });

  test("should tell a reader about this project's external KMS when it has no ID to name", () => {
    // Action
    const error = toAzureKmsDomainError(new AzureKmsFailure("key-not-found"), {
      ...CONTEXT,
      audience: "reader",
      kmsId: undefined
    });

    // Assert
    expect(error.message).toContain(
      "An organization admin must check this project's external KMS under Organization Settings > Encryption."
    );
  });

  test.each<[TAzureKmsFailureReason, string[]]>([
    ["secret-expired", [CONTEXT.clientId, "has expired"]],
    ["secret-invalid", [CONTEXT.clientId, "not its secret ID"]],
    ["app-not-found", [CONTEXT.clientId, CONTEXT.tenantId, "was not found in tenant"]],
    ["tenant-not-found", [CONTEXT.tenantId, "was not found"]],
    ["credential-refused", [CONTEXT.clientId, "refused to sign in"]],
    ["entra-throttled", [CONTEXT.clientId, "throttling sign-ins"]],
    ["vault-token-rejected", [CONTEXT.vaultHost, CONTEXT.clientId, CONTEXT.tenantId, "rejected the access token"]],
    ["vault-firewall", [CONTEXT.vaultHost, "firewall"]],
    ["vault-public-access-disabled", [CONTEXT.vaultHost, "EXTERNAL_KMS_ALLOW_INTERNAL_IP"]],
    [
      "vault-permission",
      [CONTEXT.vaultHost, CONTEXT.keyName, CONTEXT.clientId, "Key Vault Crypto Service Encryption User"]
    ],
    ["vault-forbidden", [CONTEXT.vaultHost, CONTEXT.keyName, CONTEXT.clientId, "refused to unwrap"]],
    ["key-not-found", [CONTEXT.vaultHost, CONTEXT.keyName, "has no version"]],
    ["key-type", [CONTEXT.vaultHost, CONTEXT.keyName, "is not an RSA key"]],
    ["key-managed", [CONTEXT.vaultHost, CONTEXT.keyName, "belongs to a certificate"]],
    ["key-disabled", [CONTEXT.vaultHost, CONTEXT.keyName, "is disabled"]],
    ["key-operations", [CONTEXT.vaultHost, CONTEXT.keyName, "wrapKey and unwrapKey"]],
    ["key-expired", [CONTEXT.vaultHost, CONTEXT.keyName, "expired on 2026-03-04", "Create a new version"]],
    ["key-not-yet-valid", [CONTEXT.vaultHost, CONTEXT.keyName, "is not active yet"]],
    ["vault-bad-request", [CONTEXT.vaultHost, CONTEXT.keyName, `could not unwrap with version '${KEY_VERSION}'`]],
    ["vault-throttled", [CONTEXT.vaultHost, "throttling"]],
    ["vault-unavailable", [CONTEXT.vaultHost, "unavailable"]],
    ["vault-not-found", [CONTEXT.vaultHost, "was not found"]],
    ["vault-unreachable", [CONTEXT.vaultHost, "could not reach"]],
    ["vault-private-address", [CONTEXT.vaultHost, "EXTERNAL_KMS_ALLOW_INTERNAL_IP"]],
    ["timeout", [CONTEXT.vaultHost, CONTEXT.keyName, "did not answer in time"]],
    ["unexpected-response", [CONTEXT.vaultHost, "did not expect"]],
    ["unexpected", [CONTEXT.vaultHost, "could not use"]]
  ])("should name to an admin what %s is about", (reason, fragments) => {
    // Action
    const error = toAzureKmsDomainError(new AzureKmsFailure(reason, DETAIL), CONTEXT);

    // Assert
    fragments.forEach((fragment) => expect(error.message).toContain(fragment));
  });

  test("should name the key version to an admin when the failure has one, and the key alone otherwise", () => {
    // Action
    const versioned = toAzureKmsDomainError(new AzureKmsFailure("vault-permission", DETAIL), CONTEXT);
    const versionless = toAzureKmsDomainError(new AzureKmsFailure("vault-permission"), {
      ...CONTEXT,
      operation: "validate"
    });

    // Assert
    expect(versioned.message).toContain(`to unwrap with version '${KEY_VERSION}' of key '${CONTEXT.keyName}' in`);
    expect(versionless.message).toContain(`to wrap with key '${CONTEXT.keyName}' in`);
  });

  test.each<[TAzureKmsErrorContext["operation"]]>([["validate"], ["wrap"], ["unwrap"]])(
    "should name to an admin the step that was refused during a %s, which only an unwrap names a version for",
    (operation) => {
      // Setup
      const context = { ...CONTEXT, operation };
      const messageOf = (reason: TAzureKmsFailureReason, detail: TAzureKmsFailureDetail) =>
        toAzureKmsDomainError(new AzureKmsFailure(reason, detail), context).message;
      const app = `Azure app '${CONTEXT.clientId}'`;
      const vault = `Azure Key Vault '${CONTEXT.vaultHost}'`;
      const key = `key '${CONTEXT.keyName}'`;
      const version = `version '${KEY_VERSION}' of ${key}`;
      const roleHint =
        "Assign it the Key Vault Crypto Service Encryption User role on the key or the vault, or the Wrap Key and Unwrap Key key permissions in the vault's access policy. A new role assignment can take several minutes to apply.";

      // Action
      const unwrapNotAllowed = messageOf("vault-permission", { keyVersion: KEY_VERSION });
      const wrapNotAllowed = messageOf("vault-permission", {});
      const unwrapRefused = messageOf("vault-forbidden", { keyVersion: KEY_VERSION });
      const wrapRefused = messageOf("vault-forbidden", {});

      // Assert
      expect(unwrapNotAllowed).toBe(`${app} is not allowed to unwrap with ${version} in ${vault}. ${roleHint}`);
      expect(wrapNotAllowed).toBe(`${app} is not allowed to wrap with ${key} in ${vault}. ${roleHint}`);
      expect(unwrapRefused).toBe(
        `${vault} refused to unwrap with ${version}. Check that the key version is enabled and not expired, that the key allows the wrapKey and unwrapKey operations, that the vault's firewall allows Infisical, and that ${app} holds the Key Vault Crypto Service Encryption User role.`
      );
      expect(wrapRefused).toBe(
        `${vault} refused to wrap with ${key}. Check that the key version is enabled and not expired, that the key allows the wrapKey and unwrapKey operations, that the vault's firewall allows Infisical, and that ${app} holds the Key Vault Crypto Service Encryption User role.`
      );
    }
  );

  test.each<[TAzureKmsErrorContext["operation"]]>([["validate"], ["wrap"], ["unwrap"]])(
    "should tell an admin of a request rejected during a %s what was wrong with it, by whether it names a version",
    (operation) => {
      // Setup
      const context = { ...CONTEXT, operation };
      const errorOf = (detail: TAzureKmsFailureDetail) =>
        toAzureKmsDomainError(new AzureKmsFailure("vault-bad-request", detail), context);

      // Action
      const unwrap = errorOf({ keyVersion: KEY_VERSION });
      const wrap = errorOf({});

      // Assert
      expect(unwrap.message).toBe(
        `Azure Key Vault '${CONTEXT.vaultHost}' could not unwrap with version '${KEY_VERSION}' of key '${CONTEXT.keyName}': that version did not wrap this data, so the vault may hold a different key under this name.`
      );
      expect(wrap.message).toBe(
        `Azure Key Vault '${CONTEXT.vaultHost}' rejected the request to wrap with key '${CONTEXT.keyName}'.`
      );
      [unwrap, wrap].forEach((error) => {
        expect(error.constructor).toBe(RuleViolationError);
        expect(error.message).not.toContain("RSA");
      });
    }
  );

  test("should tell an admin which version is disabled when the failure names one, and the current one otherwise", () => {
    // Action
    const versioned = toAzureKmsDomainError(new AzureKmsFailure("key-disabled", { keyVersion: KEY_VERSION }), CONTEXT);
    const versionless = toAzureKmsDomainError(new AzureKmsFailure("key-disabled"), CONTEXT);

    // Assert
    expect(versioned.message).toBe(
      `Version '${KEY_VERSION}' of key '${CONTEXT.keyName}' in Azure Key Vault '${CONTEXT.vaultHost}' is disabled. Enable that version.`
    );
    expect(versionless.message).toBe(
      `The current version of key '${CONTEXT.keyName}' in Azure Key Vault '${CONTEXT.vaultHost}' is disabled. Enable it, or create a new version.`
    );
    [versioned, versionless].forEach((error) => expect(error.constructor).toBe(RuleViolationError));
  });

  test("should tell an admin when the current version expired, with the day when it is known", () => {
    // Setup
    const keyExpiredAt = new Date("2026-03-04T23:59:59Z");

    // Action
    const dated = toAzureKmsDomainError(new AzureKmsFailure("key-expired", { keyExpiredAt }), CONTEXT);
    const undated = toAzureKmsDomainError(new AzureKmsFailure("key-expired"), CONTEXT);

    // Assert
    expect(dated.message).toBe(
      `The current version of key '${CONTEXT.keyName}' in Azure Key Vault '${CONTEXT.vaultHost}' expired on 2026-03-04, and Azure Key Vault does not wrap with an expired version. Create a new version of the key (rotate it), then try again.`
    );
    expect(undated.message).toBe(
      `The current version of key '${CONTEXT.keyName}' in Azure Key Vault '${CONTEXT.vaultHost}' expired, and Azure Key Vault does not wrap with an expired version. Create a new version of the key (rotate it), then try again.`
    );
    [dated, undated].forEach((error) => expect(error.constructor).toBe(RuleViolationError));
  });

  test.each<[TAzureKmsFailureReason, string]>([
    [
      "key-not-yet-valid",
      `The current version of key '${CONTEXT.keyName}' in Azure Key Vault '${CONTEXT.vaultHost}' is not active yet, and Azure Key Vault does not wrap with a version before its activation date. Set the activation date to now or earlier, or create a new version.`
    ],
    [
      "key-operations",
      `Key '${CONTEXT.keyName}' in Azure Key Vault '${CONTEXT.vaultHost}' does not permit the wrapKey and unwrapKey operations. Add both to the key's permitted operations.`
    ]
  ])("should tell an admin about %s in the same words whether or not a version is named", (reason, message) => {
    // Action
    const versioned = toAzureKmsDomainError(new AzureKmsFailure(reason, { keyVersion: KEY_VERSION }), CONTEXT);
    const versionless = toAzureKmsDomainError(new AzureKmsFailure(reason), CONTEXT);

    // Assert
    [versioned, versionless].forEach((error) => {
      expect(error.constructor).toBe(RuleViolationError);
      expect(error.message).toBe(message);
    });
  });

  test.each<[TAzureKmsFailureReason, string | undefined, string]>([
    ["key-disabled", "KeyDisabled", "the key version is disabled"],
    ["key-expired", "KeyExpired", "the current version of the key has expired"],
    ["key-not-yet-valid", "KeyNotYetValid", "the current version of the key is not active yet"],
    ["key-operations", "KeyOperationForbidden", "the key does not permit the wrapKey and unwrapKey operations"],
    ["vault-bad-request", undefined, "Azure Key Vault rejected the request"]
  ])(
    "should tell a reader about %s with the cause, who must act and Azure's codes, and nothing that names the key",
    (reason, innerCode, cause) => {
      // Setup
      const detail: TAzureKmsFailureDetail = {
        status: innerCode ? 403 : 400,
        code: innerCode ? "Forbidden" : "BadParameter",
        innerCode,
        requestId: VAULT_REQUEST_ID,
        upstreamMessage: "Operation unwrapKey is not allowed on a disabled key.",
        keyExpiredAt: new Date("2026-03-04T05:06:07Z")
      };
      const reader: TAzureKmsErrorContext = { ...CONTEXT, audience: "reader" };
      const azureError = innerCode ? `Forbidden / ${innerCode}` : "BadParameter";
      const mustAct = `An organization admin must check the external KMS with ID '${CONTEXT.kmsId}' under Organization Settings > Encryption.`;

      // Action
      const unwrap = toAzureKmsDomainError(new AzureKmsFailure(reason, { ...detail, keyVersion: KEY_VERSION }), reader);
      const wrap = toAzureKmsDomainError(new AzureKmsFailure(reason, detail), { ...reader, operation: "wrap" });

      // Assert
      expect(unwrap.message).toBe(
        `Azure Key Vault could not unwrap this project's encryption key: ${cause}. ${mustAct} (Azure error ${azureError}, key version ${KEY_VERSION}, request ID ${VAULT_REQUEST_ID})`
      );
      expect(wrap.message).toBe(
        `Azure Key Vault could not wrap this project's encryption key: ${cause}. ${mustAct} (Azure error ${azureError}, request ID ${VAULT_REQUEST_ID})`
      );
      [unwrap, wrap].forEach((error) => {
        expect(error.constructor).toBe(StateConflictError);
        expect(error.name).toBe(EXTERNAL_KMS_REFUSED_ERROR_NAME);
        [CONTEXT.vaultHost, "contoso-prod", CONTEXT.keyName, CONTEXT.tenantId, CONTEXT.clientId].forEach((hidden) =>
          expect(error.message).not.toContain(hidden)
        );
        expect(error.message).not.toContain("Operation unwrapKey");
        expect(error.message).not.toContain("2026-03-04");
      });
    }
  );

  test("should tell an admin when the check was opening the key of a project", () => {
    // Action
    const error = toAzureKmsDomainError(new AzureKmsFailure("key-not-found", DETAIL), {
      ...CONTEXT,
      openingExistingProjectKey: true
    });

    // Assert
    expect(error.message).toBe(
      `Azure Key Vault '${CONTEXT.vaultHost}' has no version '${KEY_VERSION}' of key '${CONTEXT.keyName}'. Check the key name, and that the key was not deleted. Infisical checked this by opening the key of a project that already uses this KMS, which this configuration must be able to do. If the vault changed, restore the original key into it from a backup. Azure said: "Caller is not authorized to perform action on resource."`
    );
  });

  test.each(REASONS)(
    "should say a project key was being opened about %s only when the failure names the key version",
    (reason) => {
      // Setup
      const context = { ...CONTEXT, openingExistingProjectKey: true };
      const sentence =
        "Infisical checked this by opening the key of a project that already uses this KMS, which this configuration must be able to do. If the vault changed, restore the original key into it from a backup.";

      // Action
      const unwrapFailed = toAzureKmsDomainError(new AzureKmsFailure(reason, DETAIL), context);
      const failedBefore = toAzureKmsDomainError(
        new AzureKmsFailure(reason, { ...DETAIL, keyVersion: undefined }),
        context
      );
      const notOpening = toAzureKmsDomainError(new AzureKmsFailure(reason, DETAIL), CONTEXT);

      // Assert
      expect(unwrapFailed.message).toContain(
        `${sentence} Azure said: "Caller is not authorized to perform action on resource."`
      );
      expect(failedBefore.message).not.toContain("Infisical checked this");
      expect(failedBefore.message).not.toContain("restore the original key");
      expect(notOpening.message).not.toContain("Infisical checked this");
    }
  );

  test("should leave out what Azure said when it said nothing", () => {
    // Action
    const error = toAzureKmsDomainError(new AzureKmsFailure("vault-unavailable", { status: 503 }), CONTEXT);

    // Assert
    expect(error.message).toBe(`Azure Key Vault '${CONTEXT.vaultHost}' is unavailable. Try again later.`);
  });

  test.each<[TAzureKmsErrorContext["audience"]]>([["admin"], ["reader"]])(
    "should give a %s a plain error as the cause, with the facts and nothing else",
    (audience) => {
      // Action
      const error = toAzureKmsDomainError(new AzureKmsFailure("vault-permission", DETAIL), { ...CONTEXT, audience });

      // Assert
      expect(error).toBeInstanceOf(DomainError);
      expect(isAxiosError(error.cause)).toBe(false);
      expect((error.cause as Error).constructor).toBe(Error);
      expect((error.cause as Error).message).toBe(
        `Azure Key Vault KMS unwrap failed [reason=vault-permission] [status=403] [code=Forbidden] [innerCode=ForbiddenByRbac] [requestId=${VAULT_REQUEST_ID}]`
      );
    }
  );

  test("should give a cause with the reason alone when nothing else is known", () => {
    // Action
    const error = toAzureKmsDomainError(new AzureKmsFailure("timeout"), { ...CONTEXT, operation: "validate" });

    // Assert
    expect((error.cause as Error).message).toBe("Azure Key Vault KMS validate failed [reason=timeout]");
  });
});

describe("signInFailureHoldMs", () => {
  test.each<[TAzureKmsFailureReason]>([
    ["secret-expired"],
    ["secret-invalid"],
    ["app-not-found"],
    ["tenant-not-found"],
    ["credential-refused"]
  ])("should hold a %s refusal for 30 seconds", (reason) => {
    // Action + Assert
    expect(signInFailureHoldMs(new AzureKmsFailure(reason))).toBe(30_000);
  });

  test.each([
    ["the Retry-After it carries", 20, 20_000],
    ["60 seconds at most", 61, 60_000],
    ["15 seconds when it carries no Retry-After", undefined, 15_000]
  ])("should hold a throttling failure for %s", (_name, retryAfterSeconds, holdMs) => {
    // Action + Assert
    expect(signInFailureHoldMs(new AzureKmsFailure("entra-throttled", { retryAfterSeconds }))).toBe(holdMs);
  });

  test.each(
    REASONS.filter((reason) => OUTCOMES[reason] !== "refused" && reason !== "entra-throttled").concat([
      "vault-token-rejected",
      "vault-permission",
      "key-not-found"
    ])
  )("should not hold %s, which is not a refused credential", (reason) => {
    // Action + Assert
    expect(signInFailureHoldMs(new AzureKmsFailure(reason, { retryAfterSeconds: 30 }))).toBe(0);
  });

  test.each([[new Error("socket hang up")], ["boom"], [undefined], [httpError(401, entraBody("invalid_client"))]])(
    "should not hold %s, which is not an Azure failure",
    (error) => {
      // Action + Assert
      expect(signInFailureHoldMs(error)).toBe(0);
    }
  );
});

describe("isRefusedSignIn", () => {
  const REFUSALS: TAzureKmsFailureReason[] = [
    "secret-expired",
    "secret-invalid",
    "app-not-found",
    "tenant-not-found",
    "credential-refused"
  ];

  test.each(REFUSALS)("should count %s as a credential Entra refused", (reason) => {
    // Action + Assert
    expect(isRefusedSignIn(new AzureKmsFailure(reason, { status: 401 }))).toBe(true);
  });

  test.each(REASONS.filter((reason) => !REFUSALS.includes(reason)))(
    "should not count %s, which says nothing against the credential",
    (reason) => {
      // Action + Assert
      expect(isRefusedSignIn(new AzureKmsFailure(reason, { status: 401, retryAfterSeconds: 30 }))).toBe(false);
    }
  );

  test.each([[new Error("socket hang up")], ["boom"], [undefined], [httpError(401, entraBody("invalid_client"))]])(
    "should not count %s, which is not an Azure failure",
    (error) => {
      // Action + Assert
      expect(isRefusedSignIn(error)).toBe(false);
    }
  );
});
