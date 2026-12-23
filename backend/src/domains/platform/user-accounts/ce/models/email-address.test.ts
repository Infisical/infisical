import { RuleViolationError } from "@app/domains/lib/errors";

import { EmailAddress } from "./email-address";

describe("EmailAddress.parse", () => {
  test("should trim and lowercase the address", () => {
    // Setup
    const raw = "  Ada@Example.COM ";

    // Action
    const address = EmailAddress.parse(raw);

    // Assert
    expect(address.value).toBe("ada@example.com");
  });

  test.each([
    ["ada@", "Missing email domain"],
    ["@example.com", "Missing user identifier in email"]
  ])("should refuse %s", (raw, message) => {
    // Setup
    const attempt = () => EmailAddress.parse(raw);

    // Action and assert
    expect(attempt).toThrow(message);
    expect(attempt).toThrow(RuleViolationError);
  });

  test("should refuse a domain that is not valid", () => {
    // Setup
    const attempt = () => EmailAddress.parse("ada@not a domain");

    // Action and assert
    expect(attempt).toThrow("Invalid email domain");
  });
});

describe("EmailAddress.findMalformed", () => {
  test("should return the addresses parse refuses, as given", () => {
    // Action
    const malformed = EmailAddress.findMalformed([" Ada@Example.com", "Not-An-Email", "ada@", "@example.com"]);

    // Assert
    expect(malformed).toEqual(["Not-An-Email", "ada@", "@example.com"]);
  });
});

describe("EmailAddress.assertNotDisposable", () => {
  test("should refuse a disposable provider, naming the step", () => {
    // Setup
    const address = EmailAddress.parse("ada@mailinator.com");

    // Action
    const attempt = () => address.assertNotDisposable("RequestEmailChangeOTP");

    // Assert
    expect(attempt).toThrow(
      "Email address 'ada@mailinator.com' is from a disposable email provider. Use a different email address."
    );
    expect(attempt).toThrow(expect.objectContaining({ name: "RequestEmailChangeOTP" }) as Error);
  });

  test("should allow an ordinary provider", () => {
    // Setup
    const address = EmailAddress.parse("ada@example.com");

    // Action
    const attempt = () => address.assertNotDisposable("step");

    // Assert
    expect(attempt).not.toThrow();
  });
});
