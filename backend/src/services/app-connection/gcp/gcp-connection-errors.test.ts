import { describeGoogleApiMessage, isGcpServiceDisabledError } from "./gcp-connection-errors";

describe("describeGoogleApiMessage", () => {
  const oneLine =
    "The CreateCertificateRequest proto is invalid: certificate.config.subject_config.subject.common_name: Field `common_name` exceeds maximum length of `64` specified in RFC 5280";

  it.each([
    ["the two characters backslash and n", "\\n"],
    ["a line break", "\n"],
    ["a CRLF line break", "\r\n"]
  ])("folds a bulleted line Google split off with %s into one line", (_label, lineBreak) => {
    const folded = describeGoogleApiMessage(
      `The CreateCertificateRequest proto is invalid:${lineBreak}  * certificate.config.subject_config.subject.common_name: Field \`common_name\` exceeds maximum length of \`64\` specified in RFC 5280.`
    );

    expect(folded).toBe(oneLine);
    expect(folded).not.toContain("\\n");
    expect(folded).not.toContain("\n");
  });

  it("joins two bulleted lines with a semicolon", () => {
    expect(
      describeGoogleApiMessage(
        "The CreateCertificateRequest proto is invalid:\\n  * certificate.lifetime: Field `lifetime` is required.\\n  - certificate.config: Field `config` is required."
      )
    ).toBe(
      "The CreateCertificateRequest proto is invalid: certificate.lifetime: Field `lifetime` is required; certificate.config: Field `config` is required"
    );
  });

  it("drops empty lines", () => {
    expect(describeGoogleApiMessage("First problem.\\n\\n   \n* \nSecond problem.")).toBe(
      "First problem; Second problem"
    );
  });

  it("cuts the message at 500 characters after folding it", () => {
    const folded = describeGoogleApiMessage(`invalid:\\n  * ${"a".repeat(300)}.\\n  * ${"b".repeat(300)}.`);

    expect(folded).toBe(`invalid: ${"a".repeat(300)}; ${"b".repeat(189)}...`);
  });

  it("keeps a one-line message's words and drops its final period", () => {
    expect(describeGoogleApiMessage("  Requested lifetime exceeds the pool's maximum.  ")).toBe(
      "Requested lifetime exceeds the pool's maximum"
    );
  });
});

describe("isGcpServiceDisabledError", () => {
  it("detects a disabled API from the SERVICE_DISABLED reason", () => {
    expect(
      isGcpServiceDisabledError({ error: { details: [{ reason: "SERVICE_DISABLED" }] } }, "Cloud DNS API is disabled.")
    ).toBe(true);
  });

  it("detects a disabled API from the accessNotConfigured reason", () => {
    expect(isGcpServiceDisabledError({ error: { errors: [{ reason: "accessNotConfigured" }] } }, "")).toBe(true);
  });

  it("falls back to Google's disabled-API message", () => {
    expect(
      isGcpServiceDisabledError(undefined, "Cloud DNS API has not been used in project 123 before or it is disabled.")
    ).toBe(true);
  });

  it("does not treat other disabled resources as a disabled API", () => {
    expect(isGcpServiceDisabledError(undefined, "The billing account for the project is disabled.")).toBe(false);
  });
});
