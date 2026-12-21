import { crypto } from "@app/lib/crypto";

import { AccessTokenSigner } from "./signer";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const AUTH_SECRET = "test-auth-secret";

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

describe("AccessTokenSigner.sign", () => {
  test("should sign the payload with the auth secret and no expiry", () => {
    // Setup
    const signer = new AccessTokenSigner(AUTH_SECRET);

    // Action
    const token = signer.sign({ gatewayId: "gateway-1", tokenVersion: 2 });

    // Assert
    const payload = crypto.jwt().verify(token, AUTH_SECRET) as Record<string, unknown>;
    expect(payload).toMatchObject({ gatewayId: "gateway-1", tokenVersion: 2 });
    expect(payload).not.toHaveProperty("exp");
  });

  test("should produce a token another secret refuses", () => {
    // Setup
    const signer = new AccessTokenSigner(AUTH_SECRET);

    // Action
    const token = signer.sign({ relayId: "relay-1" });

    // Assert
    expect(() => crypto.jwt().verify(token, "another-secret")).toThrow();
  });
});
