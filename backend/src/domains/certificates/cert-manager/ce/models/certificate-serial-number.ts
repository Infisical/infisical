// Stored serials are 20 bytes, zero-padded.
const STORED_SERIAL_NUMBER_HEX_LENGTH = 40;

// A certificate serial number as hex. A parser drops leading zeros and the DER sign byte that a stored serial may
// keep, and the reverse, so a lookup by serial tries every way it can be stored.
export class CertificateSerialNumber {
  private constructor(private readonly value: string) {}

  static of(value: string): CertificateSerialNumber {
    return new CertificateSerialNumber(value);
  }

  // Lowercase, without leading zeros. What the CRL lists and the serial lock key is built from.
  get minimal(): string {
    return this.value.toLowerCase().replace(/^0+(?=.)/, "");
  }

  // The value as given, then every spelling a stored serial may have, without duplicates.
  spellings(): string[] {
    const { minimal } = this;
    const byteAligned = minimal.length % 2 === 0 ? minimal : `0${minimal}`;
    const withSignByte = /^[89a-f]/.test(byteAligned) ? [`00${byteAligned}`] : [];
    return [
      ...new Set([
        this.value,
        minimal,
        byteAligned,
        ...withSignByte,
        minimal.padStart(STORED_SERIAL_NUMBER_HEX_LENGTH, "0")
      ])
    ];
  }

  // spellings() in lowercase and uppercase, after the value as given. Discovery stores serials in uppercase (Node's
  // X509Certificate) and issuance in lowercase, and every lookup compares strings exactly.
  spellingsInEitherCase(): string[] {
    const spellings = CertificateSerialNumber.of(this.value.toLowerCase()).spellings();
    return [...new Set([this.value, ...spellings, ...spellings.map((spelling) => spelling.toUpperCase())])];
  }

  toJSON(): string {
    return this.value;
  }
}
