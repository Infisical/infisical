import jwt from "jsonwebtoken";

import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  ExternalSystemError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { OauthGrantType } from "@app/lib/auth/oauth";

import { OauthGrantRefusalCode, OauthGrantRefusedError } from "../models/oauth-grant-refused-error";
import { OauthIssuanceFailedError } from "../models/oauth-issuance-failed-error";
import { OauthResourceUnavailableError } from "../models/oauth-resource-unavailable-error";
import { OauthTokenError, OauthTokenErrorCode, toErrorDescription, toOauthTokenError } from "./oauth-token-error";

describe("OauthTokenError", () => {
  test("derives the status code from the RFC error code", () => {
    // RFC 6749 section 5.2 puts every code at 400 and allows 401 for invalid_client alone.
    expect(new OauthTokenError({ code: OauthTokenErrorCode.InvalidGrant, message: "x" }).statusCode).toBe(400);
    expect(new OauthTokenError({ code: OauthTokenErrorCode.InvalidRequest, message: "x" }).statusCode).toBe(400);
    expect(new OauthTokenError({ code: OauthTokenErrorCode.UnauthorizedClient, message: "x" }).statusCode).toBe(400);
    expect(new OauthTokenError({ code: OauthTokenErrorCode.InvalidTarget, message: "x" }).statusCode).toBe(400);
    expect(new OauthTokenError({ code: OauthTokenErrorCode.InvalidClient, message: "x" }).statusCode).toBe(401);
    expect(new OauthTokenError({ code: OauthTokenErrorCode.ServerError, message: "x" }).statusCode).toBe(500);
  });
});

describe("toOauthTokenError", () => {
  test.each([
    [OauthGrantRefusalCode.InvalidGrant, OauthTokenErrorCode.InvalidGrant, 400],
    [OauthGrantRefusalCode.UnauthorizedClient, OauthTokenErrorCode.UnauthorizedClient, 400],
    [OauthGrantRefusalCode.InvalidClient, OauthTokenErrorCode.InvalidClient, 401]
  ])("answers a domain refusal carrying %s with its own code, on every grant", (refusalCode, code, statusCode) => {
    const refusal = new OauthGrantRefusedError(refusalCode, "Redirect URI mismatch.");

    [OauthGrantType.AuthorizationCode, OauthGrantType.RefreshToken, OauthGrantType.TokenExchange, undefined].forEach(
      (grantType) => {
        const mapped = toOauthTokenError(refusal, grantType);

        expect(mapped.oauthErrorCode).toBe(code);
        expect(mapped.statusCode).toBe(statusCode);
        expect(mapped.message).toBe("Redirect URI mismatch.");
      }
    );
  });

  test("passes an already-mapped error through untouched", () => {
    const error = new OauthTokenError({ code: OauthTokenErrorCode.InvalidClient, message: "bad secret" });

    expect(toOauthTokenError(error)).toBe(error);
  });

  test("maps a rejected grant to invalid_grant on the redirect and refresh grants", () => {
    const rejected = new AuthenticationRefusedError({ message: "Invalid or expired authorization code" });

    expect(toOauthTokenError(rejected, OauthGrantType.AuthorizationCode).oauthErrorCode).toBe(
      OauthTokenErrorCode.InvalidGrant
    );
    expect(toOauthTokenError(rejected, OauthGrantType.RefreshToken).oauthErrorCode).toBe(
      OauthTokenErrorCode.InvalidGrant
    );
  });

  // RFC 8693 section 2.2.2: a subject_token invalid for any reason, or unacceptable based on policy,
  // MUST be answered with invalid_request rather than the invalid_grant RFC 6749 would suggest.
  test("maps a rejected subject token to invalid_request on the exchange grant", () => {
    const mapped = toOauthTokenError(
      new AuthenticationRefusedError({ message: "The subject token has expired." }),
      OauthGrantType.TokenExchange
    );

    expect(mapped.oauthErrorCode).toBe(OauthTokenErrorCode.InvalidRequest);
    expect(mapped.statusCode).toBe(400);
    expect(mapped.message).toBe("The subject token has expired.");
  });

  // getOrgPermission and the org's sign-in policy refuse a subject with PermissionDeniedError where the exchange's own
  // membership checks refuse it with AuthenticationRefusedError. Both are the user being unable to act, not an outage.
  test("maps a permission refusal the same way as a rejected grant", () => {
    const refused = new PermissionDeniedError({
      message: "You are not a member of this organization with ID 8f2c."
    });

    const onExchange = toOauthTokenError(refused, OauthGrantType.TokenExchange);
    expect(onExchange.oauthErrorCode).toBe(OauthTokenErrorCode.InvalidRequest);
    expect(onExchange.statusCode).toBe(400);
    expect(onExchange.message).toBe("You are not a member of this organization with ID 8f2c.");

    expect(toOauthTokenError(refused, OauthGrantType.AuthorizationCode).oauthErrorCode).toBe(
      OauthTokenErrorCode.InvalidGrant
    );
  });

  // jsonwebtoken raises these out of refresh token validation. An expired or malformed refresh token is the client
  // presenting a token we will not act on, not an outage, so it must not fall through to a 500.
  test("maps an expired or malformed refresh token to invalid_grant", () => {
    const expired = new jwt.TokenExpiredError("jwt expired", new Date(0));
    const onRefresh = toOauthTokenError(expired, OauthGrantType.RefreshToken);

    expect(onRefresh.oauthErrorCode).toBe(OauthTokenErrorCode.InvalidGrant);
    expect(onRefresh.statusCode).toBe(400);
    expect(onRefresh.error).toBe(expired);

    expect(
      toOauthTokenError(new jwt.JsonWebTokenError("invalid signature"), OauthGrantType.RefreshToken).statusCode
    ).toBe(400);
    expect(
      toOauthTokenError(new jwt.NotBeforeError("jwt not active", new Date(0)), OauthGrantType.RefreshToken).statusCode
    ).toBe(400);
  });

  // The library's wording describes our internals rather than what the client should do.
  test("does not pass jsonwebtoken's own wording on to the client", () => {
    const mapped = toOauthTokenError(new jwt.JsonWebTokenError("invalid signature"), OauthGrantType.RefreshToken);

    expect(mapped.message).not.toContain("jwt");
    expect(mapped.message).not.toContain("signature");
  });

  // RFC 8693 section 2.2.2 again: the exchange owes invalid_request where the other grants owe
  // invalid_grant, so the jsonwebtoken mapping has to key off the grant like the others.
  test("maps a jsonwebtoken failure to invalid_request on the exchange grant", () => {
    expect(
      toOauthTokenError(new jwt.JsonWebTokenError("jwt malformed"), OauthGrantType.TokenExchange).oauthErrorCode
    ).toBe(OauthTokenErrorCode.InvalidRequest);
  });

  test("maps a rule violation to invalid_request, keeping its message", () => {
    const mapped = toOauthTokenError(new RuleViolationError({ message: "Missing 'subject_token'" }));

    expect(mapped.oauthErrorCode).toBe(OauthTokenErrorCode.InvalidRequest);
    expect(mapped.message).toBe("Missing 'subject_token'");
  });

  // Its message was written for the caller, unlike that of any other fault.
  test("answers a paused resource with a 503 server_error, which a client retries without dropping its tokens", () => {
    const paused = new OauthResourceUnavailableError({ message: "The MCP gateway for this project is turned off." });

    [OauthGrantType.RefreshToken, OauthGrantType.TokenExchange, undefined].forEach((grantType) => {
      const mapped = toOauthTokenError(paused, grantType);

      expect(mapped.oauthErrorCode).toBe(OauthTokenErrorCode.ServerError);
      expect(mapped.statusCode).toBe(503);
      expect(mapped.message).toBe("The MCP gateway for this project is turned off.");
      expect(mapped.error).toBe(paused);
    });
  });

  test("maps an issuance failure to server_error, keeping its message", () => {
    const original = new OauthIssuanceFailedError({
      message: "The organization's OIDC provider could not be reached to verify the subject token."
    });
    const mapped = toOauthTokenError(original, OauthGrantType.TokenExchange);

    expect(mapped.oauthErrorCode).toBe(OauthTokenErrorCode.ServerError);
    expect(mapped.statusCode).toBe(500);
    expect(mapped.message).toBe(original.message);
    expect(mapped.error).toBe(original);
  });

  // Anything else escaped a path that was never meant to answer this endpoint, so its message was
  // written for a different envelope and could carry internals.
  test.each([
    ["a missing entity", new EntityNotFoundError({ message: "auth_token_sessions row 41 not found" })],
    [
      "an external failure that is not an issuance failure",
      new ExternalSystemError({ message: "auth_token_sessions" })
    ],
    ["a plain error", new Error("auth_token_sessions row 41 not found")]
  ])("maps %s to a generic server_error and keeps the original for logging", (_case, original) => {
    const mapped = toOauthTokenError(original);

    expect(mapped.oauthErrorCode).toBe(OauthTokenErrorCode.ServerError);
    expect(mapped.statusCode).toBe(500);
    expect(mapped.message).not.toContain("auth_token_sessions");
    expect(mapped.error).toBe(original);
  });
});

describe("toErrorDescription", () => {
  // RFC 6749 section 5.2 allows only %x20-21 / %x23-5B / %x5D-7E.
  test("replaces the two characters the charset excludes", () => {
    expect(toErrorDescription('audience "api://x" is wrong')).toBe("audience 'api://x' is wrong");
    expect(toErrorDescription("path a\\b")).toBe("path a'b");
  });

  test("collapses everything outside the charset to single spaces", () => {
    expect(toErrorDescription("first\n\tsecondéthird")).toBe("first second third");
  });

  test("keeps the punctuation our messages actually use", () => {
    const message = "Set one up under Settings > SSO & Provisioning first. Yours uses 'HS256' (bad).";

    expect(toErrorDescription(message)).toBe(message);
  });

  test("bounds the length, so a schema failure cannot echo an unbounded issue list", () => {
    expect(toErrorDescription("a".repeat(900))).toHaveLength(512);
  });
});
