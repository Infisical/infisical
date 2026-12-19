import { CertificateSerialNumber } from "./certificate-serial-number";

const spellings = (serialNumber: string) => CertificateSerialNumber.of(serialNumber).spellingsInEitherCase();

describe("CertificateSerialNumber.spellingsInEitherCase", () => {
  test("should cover a serial stored with a leading zero byte and the same serial parsed without it", () => {
    const stored = `00${"ab".repeat(19)}`;
    const parsed = "ab".repeat(19);

    expect(spellings(parsed)).toContain(stored);
    expect(spellings(stored)).toContain(parsed);
  });

  test.each([16, 20])("should cover a %i-byte serial stored with the DER sign byte", (byteCount) => {
    const parsed = `9f${"ab".repeat(byteCount - 1)}`;
    const stored = `00${parsed}`;

    expect(spellings(parsed)).toContain(stored);
    expect(spellings(stored)).toContain(parsed);
  });

  test("should add no sign byte spelling to a serial whose top bit is clear", () => {
    expect(spellings(`7f${"ab".repeat(15)}`)).not.toContain(`007f${"ab".repeat(15)}`);
  });

  test("should cover a stored serial whose second byte starts with a zero digit", () => {
    const stored = `000a${"bc".repeat(18)}`;
    const parsed = `0a${"bc".repeat(18)}`;

    expect(spellings(parsed)).toContain(stored);
    expect(spellings(stored)).toContain(parsed);
  });

  test("should keep the value as given first, then each spelling in both cases without duplicates", () => {
    const result = spellings("8A1B2C");

    expect(result[0]).toBe("8A1B2C");
    expect(result).toEqual(expect.arrayContaining(["8a1b2c", "8a1b2c".padStart(40, "0"), "8A1B2C".padStart(40, "0")]));
    expect(new Set(result).size).toBe(result.length);
  });
});
