import { KmipCertificateSerial } from "./kmip-certificate-serial";

const candidatesOf = (presented: string) => KmipCertificateSerial.fromPresented(presented).candidates;

describe("KmipCertificateSerial.fromPresented", () => {
  test("should restore the leading zeros and case of a hex serial", () => {
    // Setup
    const stored = "00ab0000000000000000000000000000000000cd";

    // Action
    const candidates = candidatesOf(" AB0000000000000000000000000000000000CD ");

    // Assert
    expect(candidates).toEqual([stored]);
  });

  test("should read an all-digit serial as hex first and as decimal second", () => {
    expect(candidatesOf("255")).toEqual(["255".padStart(40, "0"), "ff".padStart(40, "0")]);
  });

  test("should give one candidate when both readings agree", () => {
    expect(candidatesOf("7")).toEqual(["7".padStart(40, "0")]);
  });

  test("should find a stored serial from its decimal form", () => {
    // Setup
    const stored = "0123456789abcdef0123456789abcdef01234567";

    // Action
    const candidates = candidatesOf(BigInt(`0x${stored}`).toString(10));

    // Assert
    expect(candidates).toContain(stored);
  });

  test.each(["", "  ", "xyz", "0x1f", "12-34"])("should give no candidates for %j", (presented) => {
    expect(candidatesOf(presented)).toEqual([]);
  });
});
