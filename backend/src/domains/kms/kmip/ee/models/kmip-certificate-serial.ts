import RE2 from "re2";

const HEX_REGEX = new RE2(/^[0-9a-fA-F]+$/);
const DECIMAL_REGEX = new RE2(/^[0-9]+$/);

// Stored serials are 20 random bytes in lowercase hex.
const STORED_SERIAL_HEX_LENGTH = 40;

// A certificate serial number as a KMIP server presents it. The daemon formats serials from a Go big.Int (decimal for
// the client certificate, hex for the server's, leading zeros dropped), so an all-digit value is ambiguous and is read
// both ways.
export class KmipCertificateSerial {
  private constructor(private readonly storedForms: string[]) {}

  static fromPresented(presented: string): KmipCertificateSerial {
    const value = presented.trim();
    const readings: bigint[] = [];
    if (HEX_REGEX.test(value)) readings.push(BigInt(`0x${value}`));
    if (DECIMAL_REGEX.test(value)) readings.push(BigInt(value));
    const storedForms = readings.map((reading) => reading.toString(16).padStart(STORED_SERIAL_HEX_LENGTH, "0"));
    return new KmipCertificateSerial([...new Set(storedForms)]);
  }

  // Empty when the presented value is neither hex nor decimal, so it matches no certificate.
  get candidates(): string[] {
    return [...this.storedForms];
  }
}
