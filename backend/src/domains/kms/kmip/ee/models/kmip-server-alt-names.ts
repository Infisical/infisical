import { RuleViolationError } from "@app/domains/lib/errors";
import { isValidIp } from "@app/lib/ip";
import { isFQDN } from "@app/lib/validator/validate-url";

export type TKmipServerAltName = { type: "dns" | "ip"; value: string };

const typeOf = (name: string): TKmipServerAltName["type"] | null => {
  if (isValidIp(name)) return "ip";
  if (isFQDN(name, { allow_wildcard: true, require_tld: false })) return "dns";
  return null;
};

// The comma-separated hostnames and IPs a KMIP server is reached at, which become its certificate's SANs. Saving a
// server and issuing its certificate share this rule, so every name Infisical saves is one it can put in a certificate.
export class KmipServerAltNames {
  static readonly INVALID_NAME_MESSAGE =
    "Each hostname or IP must be a hostname (such as kmip.example.com or localhost) or an IP address";

  // The varchar(4096) columns on the server and its certificates store the list as toString() writes it.
  static readonly MAX_LENGTH = 4096;

  static readonly TOO_LONG_MESSAGE = `Hostnames or IPs must be at most ${KmipServerAltNames.MAX_LENGTH} characters`;

  private constructor(private readonly names: string[]) {}

  static fromList(list: string): KmipServerAltNames {
    return new KmipServerAltNames(list.split(",").map((name) => name.trim()));
  }

  // An empty list is valid to save, but no certificate can be issued for it.
  isValid(): boolean {
    return this.toString() === "" || this.names.every((name) => typeOf(name) !== null);
  }

  fitsColumn(): boolean {
    return this.toString().length <= KmipServerAltNames.MAX_LENGTH;
  }

  forCertificate(): TKmipServerAltName[] {
    return this.names.map((value) => {
      const type = typeOf(value);
      if (!type) {
        throw new RuleViolationError({
          message: `Cannot issue a KMIP server certificate for "${value}". ${KmipServerAltNames.INVALID_NAME_MESSAGE}.`
        });
      }
      return { type, value };
    });
  }

  toString(): string {
    return this.names.join(", ");
  }
}
