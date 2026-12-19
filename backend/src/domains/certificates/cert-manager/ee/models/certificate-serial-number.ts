// Stored serials are 20 bytes, zero-padded.
const STORED_SERIAL_NUMBER_HEX_LENGTH = 40;

// A certificate serial number in any of the ways it is stored. Discovery stores serials in uppercase (Node's
// X509Certificate) and issuance in lowercase, and every lookup compares strings exactly, so each spelling is matched in
// both cases.
export class CertificateSerialNumber {
  private constructor(private readonly value: string) {}

  static of(value: string): CertificateSerialNumber {
    return new CertificateSerialNumber(value);
  }

  // The value as given, then every stored spelling in lowercase and uppercase, without duplicates.
  spellingsInEitherCase(): string[] {
    const spellings = CertificateSerialNumber.spellings(this.value.toLowerCase());
    return [...new Set([this.value, ...spellings, ...spellings.map((spelling) => spelling.toUpperCase())])];
  }

  toJSON(): string {
    return this.value;
  }

  // A parser drops leading zeros and the DER sign byte that a stored serial may keep, and the reverse.
  private static spellings(serialNumber: string): string[] {
    const minimal = serialNumber.toLowerCase().replace(/^0+(?=.)/, "");
    const byteAligned = minimal.length % 2 === 0 ? minimal : `0${minimal}`;
    const withSignByte = /^[89a-f]/.test(byteAligned) ? [`00${byteAligned}`] : [];
    return [
      ...new Set([
        serialNumber,
        minimal,
        byteAligned,
        ...withSignByte,
        minimal.padStart(STORED_SERIAL_NUMBER_HEX_LENGTH, "0")
      ])
    ];
  }
}
