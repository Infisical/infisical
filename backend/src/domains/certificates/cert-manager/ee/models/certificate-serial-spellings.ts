import { CertificateSerialNumber } from "../../ce/models/certificate-serial-number";

// Every stored spelling of a serial in lowercase and uppercase. Discovery stores serials in uppercase (Node's
// X509Certificate) and issuance in lowercase, and every lookup compares strings exactly.
export class CertificateSerialSpellings {
  private constructor(private readonly serialNumber: CertificateSerialNumber) {}

  static of(value: string): CertificateSerialSpellings {
    return new CertificateSerialSpellings(CertificateSerialNumber.of(value));
  }

  // The value as given, then each spelling in both cases, without duplicates.
  inEitherCase(): string[] {
    const value = this.serialNumber.toJSON();
    const spellings = CertificateSerialNumber.of(value.toLowerCase()).spellings();
    return [...new Set([value, ...spellings, ...spellings.map((spelling) => spelling.toUpperCase())])];
  }

  toJSON(): string {
    return this.serialNumber.toJSON();
  }
}
