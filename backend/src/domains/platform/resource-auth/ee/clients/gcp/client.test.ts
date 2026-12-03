import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { validateIamIdentity, validateIdTokenIdentity } from "@app/lib/credential-checks/gcp";

import { GcpTokenClient } from "./client";

vi.mock("@app/lib/credential-checks/gcp", () => ({
  validateIdTokenIdentity: vi.fn(),
  validateIamIdentity: vi.fn()
}));

// Neither the logger nor the crypto layer is initialised in the unit environment.
vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
// jsonwebtoken returns null for anything it cannot decode rather than throwing.
vi.mock("@app/lib/crypto", () => ({
  crypto: {
    jwt: () => ({
      decode: (token: string) => {
        try {
          return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    })
  }
}));

const SERVICE_ACCOUNT = "gateway@my-project.iam.gserviceaccount.com";
const errorContext = { resourceId: "gw-1", orgId: "org-1", resourceName: "gateway-one" };
const futureExp = () => Math.floor(Date.now() / 1000) + 600;
const jwtWith = (payload: object) => `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.y`;

// What the shared validators throw when they reject the token: the HTTP layer's UnauthorizedError, which a domain
// cannot import, so it is reproduced by its default name.
const validatorRejection = (message: string) => Object.assign(new Error(message), { name: "UnauthorizedError" });

beforeEach(() => {
  vi.mocked(validateIdTokenIdentity).mockReset();
  vi.mocked(validateIamIdentity).mockReset();
});

describe("GcpTokenClient.verify", () => {
  test("should dispatch the gce type to the ID token validator", async () => {
    // Setup
    vi.mocked(validateIdTokenIdentity).mockResolvedValue({ email: SERVICE_ACCOUNT, computeEngineDetails: undefined });
    const jwt = jwtWith({ aud: "gw-1", email: SERVICE_ACCOUNT });

    // Action
    const identity = await new GcpTokenClient().verify({ type: "gce", jwt, audience: "gw-1", errorContext });

    // Assert
    expect(identity.email).toBe(SERVICE_ACCOUNT);
    expect(validateIdTokenIdentity).toHaveBeenCalledWith({ audience: "gw-1", jwt });
    expect(validateIamIdentity).not.toHaveBeenCalled();
  });

  test("should dispatch the iam type to the signed JWT validator", async () => {
    // Setup
    vi.mocked(validateIamIdentity).mockResolvedValue({ email: SERVICE_ACCOUNT });
    const jwt = jwtWith({ sub: SERVICE_ACCOUNT, aud: "gw-1", exp: futureExp() });

    // Action
    await new GcpTokenClient().verify({ type: "iam", jwt, audience: "gw-1", errorContext });

    // Assert
    expect(validateIamIdentity).toHaveBeenCalledWith({ audience: "gw-1", jwt });
    expect(validateIdTokenIdentity).not.toHaveBeenCalled();
  });

  test("should refuse a token that does not parse before calling a validator", async () => {
    // Action
    const result = new GcpTokenClient().verify({ type: "gce", jwt: "not-a-jwt", audience: "gw-1", errorContext });

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(result).rejects.toMatchObject({
      message: "Access denied: the GCP token could not be parsed as a JWT.",
      details: { reasonCode: "gcp_malformed_token", ...errorContext }
    });
    expect(validateIdTokenIdentity).not.toHaveBeenCalled();
  });

  test("should name a format=standard token with no email claim", async () => {
    // Action
    const result = new GcpTokenClient().verify({
      type: "gce",
      jwt: jwtWith({ aud: "gw-1" }),
      audience: "gw-1",
      errorContext
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      details: { reasonCode: "gcp_missing_email_claim", resourceId: "gw-1" }
    });
    expect(validateIdTokenIdentity).not.toHaveBeenCalled();
  });

  test("should name a token minted for a different audience before calling a validator", async () => {
    // Action
    const result = new GcpTokenClient().verify({
      type: "gce",
      jwt: jwtWith({ aud: "another-gateway", email: SERVICE_ACCOUNT }),
      audience: "gw-1",
      errorContext
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      message:
        "Access denied: the GCP token was issued for a different audience. Request it with this gateway's ID (gw-1) as the audience.",
      details: { reasonCode: "gcp_token_audience_rejected", resourceId: "gw-1" }
    });
    expect(validateIdTokenIdentity).not.toHaveBeenCalled();
  });

  test("should accept an audience the token lists among several", async () => {
    // Setup
    vi.mocked(validateIdTokenIdentity).mockResolvedValue({ email: SERVICE_ACCOUNT, computeEngineDetails: undefined });
    const jwt = jwtWith({ aud: ["other", "gw-1"], email: SERVICE_ACCOUNT });

    // Action
    await new GcpTokenClient().verify({ type: "gce", jwt, audience: "gw-1", errorContext });

    // Assert
    expect(validateIdTokenIdentity).toHaveBeenCalledWith({ audience: "gw-1", jwt });
  });

  test("should report Google being unreachable separately from a rejected token", async () => {
    // Setup
    vi.mocked(validateIdTokenIdentity).mockRejectedValue(new Error("ETIMEDOUT"));

    // Action
    const result = new GcpTokenClient().verify({
      type: "gce",
      jwt: jwtWith({ aud: "gw-1", email: SERVICE_ACCOUNT }),
      audience: "gw-1",
      errorContext
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      message:
        "Access denied: the GCP token could not be checked because Google's signing key endpoint could not be reached. Retry shortly.",
      details: { reasonCode: "gcp_token_verification_failed", resourceId: "gw-1" }
    });
  });

  // The audience is settled above, so this bucket can no longer be a wrong-audience token.
  test("should report a token the validator rejected as such", async () => {
    // Setup
    vi.mocked(validateIdTokenIdentity).mockRejectedValue(validatorRejection("Invalid GCP ID token"));
    const input = {
      type: "gce" as const,
      jwt: jwtWith({ aud: "gw-1", email: SERVICE_ACCOUNT }),
      audience: "gw-1",
      errorContext
    };

    // Action
    const result = new GcpTokenClient().verify(input);

    // Assert
    await expect(result).rejects.toMatchObject({
      details: { reasonCode: "gcp_token_rejected", resourceId: "gw-1" }
    });
    await expect(new GcpTokenClient().verify(input)).rejects.toMatchObject({
      message: expect.not.stringContaining("audience") as string
    });
  });

  test("should refuse a verified iam token whose payload has no expiry", async () => {
    // Setup
    vi.mocked(validateIamIdentity).mockResolvedValue({ email: SERVICE_ACCOUNT });

    // Action
    const result = new GcpTokenClient().verify({
      type: "iam",
      jwt: jwtWith({ sub: SERVICE_ACCOUNT, aud: "gw-1" }),
      audience: "gw-1",
      errorContext
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      message:
        "Access denied: the signed GCP service account token carries no expiry. It must carry an expiry no more than 12 hours ahead.",
      details: { reasonCode: "gcp_token_lifetime_rejected" }
    });
  });

  test("should refuse a verified iam token that has already expired", async () => {
    // Setup
    vi.mocked(validateIamIdentity).mockResolvedValue({ email: SERVICE_ACCOUNT });

    // Action
    const result = new GcpTokenClient().verify({
      type: "iam",
      jwt: jwtWith({ sub: SERVICE_ACCOUNT, aud: "gw-1", exp: Math.floor(Date.now() / 1000) - 60 }),
      audience: "gw-1",
      errorContext
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(result).rejects.toMatchObject({
      message:
        "Access denied: the signed GCP service account token has already expired. It must carry an expiry no more than 12 hours ahead.",
      details: { reasonCode: "gcp_token_lifetime_rejected", ...errorContext }
    });
  });

  test("should refuse a verified iam token that expires more than 12 hours ahead", async () => {
    // Setup
    vi.mocked(validateIamIdentity).mockResolvedValue({ email: SERVICE_ACCOUNT });

    // Action
    const result = new GcpTokenClient().verify({
      type: "iam",
      jwt: jwtWith({ sub: SERVICE_ACCOUNT, aud: "gw-1", exp: Math.floor(Date.now() / 1000) + 13 * 60 * 60 }),
      audience: "gw-1",
      errorContext
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      details: { reasonCode: "gcp_token_lifetime_rejected" }
    });
  });
});
