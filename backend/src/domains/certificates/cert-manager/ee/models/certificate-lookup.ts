import RE2 from "re2";

import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { CertificateSerialNumber } from "./certificate-serial-number";

export type TCertificateLookupRecord = {
  certificateId?: string;
  serialNumbers: string[];
  fingerprintSha1?: string;
  fingerprintSha256?: string;
  commonName?: string;
};

// The identifiers a certificate row can be found by.
export type TCertificateIdentifierQuery = Omit<TCertificateLookupRecord, "commonName">;

const SEPARATORS_RE = new RE2("[\\s:-]", "g");
const HEX_RE = new RE2("^[0-9a-f]+$");
const MAX_HEX_LENGTH = 64;

// What a value someone typed to find a certificate can mean. Accepts what people copy from openssl, certutil, Venafi or
// the Infisical UI: a certificate ID, a serial number or thumbprint in any case with or without colons, spaces or
// dashes, or a common name. A 40-character value is both a valid serial and a SHA-1 thumbprint, and short hostnames
// like `db1` are valid hex, so any value that isn't an ID is looked up every way it could be read.
export class CertificateLookup {
  private constructor(
    private readonly certificateId: string | undefined,
    private readonly serialNumbers: string[],
    private readonly fingerprintSha1: string | undefined,
    private readonly fingerprintSha256: string | undefined,
    readonly commonName: string | undefined
  ) {}

  static parse(value: string): CertificateLookup {
    const trimmed = value.trim();
    if (isUuidV4(trimmed)) {
      return new CertificateLookup(trimmed.toLowerCase(), [], undefined, undefined, undefined);
    }

    const hex = trimmed.replace(SEPARATORS_RE, "").toLowerCase();
    const isHex = Boolean(hex) && hex.length <= MAX_HEX_LENGTH && HEX_RE.test(hex);

    return new CertificateLookup(
      undefined,
      isHex ? CertificateSerialNumber.of(hex).spellingsInEitherCase() : [],
      isHex && hex.length === 40 ? CertificateLookup.formatFingerprint(hex) : undefined,
      isHex && hex.length === 64 ? CertificateLookup.formatFingerprint(hex) : undefined,
      trimmed.toLowerCase()
    );
  }

  toIdentifierQuery(): TCertificateIdentifierQuery {
    return {
      certificateId: this.certificateId,
      serialNumbers: this.serialNumbers,
      fingerprintSha1: this.fingerprintSha1,
      fingerprintSha256: this.fingerprintSha256
    };
  }

  // The spellings of the matched certificates' serials this lookup did not search. A certificate deleted and imported
  // again keeps its serial under a new ID, so a second lookup by these finds every copy.
  serialsOfCopies(matches: { serialNumber: string }[]): string[] {
    const searched = new Set(this.serialNumbers);
    return [
      ...new Set(matches.flatMap((match) => CertificateSerialNumber.of(match.serialNumber).spellingsInEitherCase()))
    ].filter((serialNumber) => !searched.has(serialNumber));
  }

  toJSON(): TCertificateLookupRecord {
    return {
      ...(this.certificateId !== undefined && { certificateId: this.certificateId }),
      serialNumbers: this.serialNumbers,
      ...(this.fingerprintSha1 !== undefined && { fingerprintSha1: this.fingerprintSha1 }),
      ...(this.fingerprintSha256 !== undefined && { fingerprintSha256: this.fingerprintSha256 }),
      ...(this.commonName !== undefined && { commonName: this.commonName })
    };
  }

  // Certificates store fingerprints as uppercase bytes joined by colons.
  private static formatFingerprint(hash: string): string {
    return new RE2(".{2}", "g").match(hash.toUpperCase())?.join(":") ?? hash.toUpperCase();
  }
}
