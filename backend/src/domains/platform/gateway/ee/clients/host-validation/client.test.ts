import { RuleViolationError } from "@app/domains/lib/errors";
import { assertHostNotInfisicalInfrastructure, verifyHostInputValidity } from "@app/lib/validator/validate-host";

import { HostValidationClient } from "./client";

vi.mock("@app/lib/validator/validate-host", () => ({
  assertHostNotInfisicalInfrastructure: vi.fn(async () => undefined),
  verifyHostInputValidity: vi.fn(async ({ host }: { host: string }) => [host])
}));

// The lib validators refuse with the HTTP layer's BadRequestError, whose name is "BadRequest".
const validatorRefusal = (message: string) => Object.assign(new Error(message), { name: "BadRequest" });

afterEach(() => {
  vi.clearAllMocks();
});

describe("HostValidationClient.assertDirectAddressDialable", () => {
  test("should check the host of a well-formed direct address", async () => {
    // Setup
    const client = new HostValidationClient();

    // Action
    await client.assertDirectAddressDialable("gateway.internal:8443");

    // Assert
    expect(assertHostNotInfisicalInfrastructure).toHaveBeenCalledWith({ host: "gateway.internal" });
  });

  test("should refuse a malformed direct address with a RuleViolationError and skip the host check", async () => {
    // Setup
    const client = new HostValidationClient();

    // Action
    const result = client.assertDirectAddressDialable("gateway.internal");

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "Gateway direct address must use the host:port format, such as gateway.internal:8443"
      })
    );
    expect(assertHostNotInfisicalInfrastructure).not.toHaveBeenCalled();
  });

  test("should turn the validator's refusal of the host into a RuleViolationError with its message", async () => {
    // Setup
    const client = new HostValidationClient();
    vi.mocked(assertHostNotInfisicalInfrastructure).mockRejectedValueOnce(validatorRefusal("Host is not allowed"));

    // Action
    const result = client.assertDirectAddressDialable("10.0.0.1:8443");

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Host is not allowed" }));
  });

  test("should let any other failure of the host check through unchanged", async () => {
    // Setup
    const client = new HostValidationClient();
    const dnsFailure = Object.assign(new Error("getaddrinfo ENOTFOUND"), { name: "Error" });
    vi.mocked(assertHostNotInfisicalInfrastructure).mockRejectedValueOnce(dnsFailure);

    // Action
    const result = client.assertDirectAddressDialable("gateway.internal:8443");

    // Assert
    await expect(result).rejects.toBe(dnsFailure);
  });
});

describe("HostValidationClient.assertRelayHostValid", () => {
  test("should check the relay host as a non dynamic secret host", async () => {
    // Setup
    const client = new HostValidationClient();

    // Action
    await client.assertRelayHostValid("relay.example.com");

    // Assert
    expect(verifyHostInputValidity).toHaveBeenCalledWith({ host: "relay.example.com", isDynamicSecret: false });
  });

  test("should turn the validator's refusal into a RuleViolationError with its message", async () => {
    // Setup
    const client = new HostValidationClient();
    vi.mocked(verifyHostInputValidity).mockRejectedValueOnce(
      validatorRefusal("Local host IP addresses (localhost) are not allowed.")
    );

    // Action
    const result = client.assertRelayHostValid("localhost");

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Local host IP addresses (localhost) are not allowed." })
    );
  });

  test("should let a DNS failure the validator does not catch through unchanged", async () => {
    // Setup
    const client = new HostValidationClient();
    const dnsFailure = new Error("getaddrinfo ENOTFOUND relay.example.com");
    vi.mocked(verifyHostInputValidity).mockRejectedValueOnce(dnsFailure);

    // Action
    const result = client.assertRelayHostValid("relay.example.com");

    // Assert
    await expect(result).rejects.toBe(dnsFailure);
  });
});
