import { RuleViolationError } from "@app/domains/lib/errors";
import { extractX509CertFromChain } from "@app/lib/certificates/extract-certificate";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";

import { AccessTokenClaims, TCertificateConfirmation } from "./access-token-claims";
import { AccessTokenPolicy } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";
import {
  findNameConstraintsProblem,
  isSubjectAltNameAllowed,
  parseAllowedSubjectAltNames,
  parseSubjectDetails,
  permitsClientAuth,
  readSubjectAltNames,
  serializeAllowedSubjectAltNames,
  TNameConstraintsProblem,
  TVerifyClientCertificateChainResult,
  verifyClientCertificateChain,
  verifyDirectlyIssuedClientCertificate
} from "./tls-client-certificate";

type TNativeX509 = InstanceType<typeof crypto.nativeCrypto.X509Certificate>;

export type TTlsCertAuthRecord = TAuthMethodConfigRecord & {
  // Encrypted under the org's data key.
  encryptedCaCertificate: Buffer;
  // Comma separated; null does not restrict.
  allowedCommonNames: string | null;
  // A JSON array of entries such as "DNS:host" or "URI:spiffe://..."; null does not restrict.
  allowedSubjectAltNames: string | null;
  // Off: the configured CA must have issued the client certificate directly. On: it is a trust anchor the presented
  // intermediates chain up to.
  verifyClientCertificateChain: boolean;
  bindAccessTokenToCertificate: boolean;
};

export type TTlsCertAuthSettings = {
  encryptedCaCertificate: Buffer;
  allowedCommonNames: string | null;
  allowedSubjectAltNames: string[] | null;
  verifyClientCertificateChain: boolean;
  bindAccessTokenToCertificate: boolean;
};

// Why a presented certificate may not log in. reasonCode values are frozen: they reach the LOGIN_*_FAILED audit logs.
export type TTlsCertificateRefusal = { reasonCode: string; message: string };

export type TTlsCertificateVerdict =
  | { refusal: TTlsCertificateRefusal; certificate?: never }
  | { refusal?: never; certificate: TNativeX509 };

const CHAIN_FAILURE_MESSAGES: Record<
  Extract<TVerifyClientCertificateChainResult, { ok: false }>["reasonCode"],
  string
> = {
  ca_verification_failed: "Access denied: Certificate chain could not be validated against the provided CA.",
  certificate_expired: "Access denied: Certificate has expired.",
  certificate_not_yet_valid: "Access denied: Certificate not yet valid.",
  issuer_certificate_expired: "Access denied: A CA certificate that issued the client certificate has expired.",
  issuer_certificate_not_yet_valid:
    "Access denied: A CA certificate that issued the client certificate is not yet valid.",
  issuer_client_auth_usage_not_allowed:
    "Access denied: A CA in the certificate chain is not permitted to issue client authentication certificates.",
  name_constraint_violation:
    "Access denied: The client certificate's name is outside the namespace its issuing CA is permitted to certify.",
  path_length_exceeded: "Access denied: The certificate chain has more intermediate CAs than a CA in it permits.",
  unsupported_name_constraint:
    "Access denied: A CA in the certificate chain restricts a URI name that is not a fully qualified domain name, so no client certificate can satisfy it."
};

const nameConstraintsProblemMessage = (problem: TNameConstraintsProblem) => {
  if (problem.kind === "unparseable_certificate")
    return "CA certificate could not be decoded. Provide a PEM-encoded X.509 certificate that conforms to RFC 5280.";

  if (problem.kind === "unreadable_extension")
    return "CA certificate's name constraints extension is malformed, so the namespace it restricts cannot be honored and no certificate it issues could be used to log in. Provide a CA certificate whose name constraints are well-formed.";

  return `CA certificate restricts the URI name "${problem.constraint}", which is not a fully qualified domain name, so no certificate it issues could be used to log in. A URI name constraint restricts the host only, such as "example.org". To restrict individual workload identities, use allowed subject alternative names instead.`;
};

const normalizeCaCertificate = (caCertificate: string) => caCertificate.replace(/\s+/g, "");

// The chain arrives percent-encoded, since that is what a TLS-terminating proxy emits (nginx's
// `$ssl_client_escaped_cert` and equivalents). A value that will not decode is a malformed request, not an untrusted
// certificate, hence 400 rather than 401.
const decodeClientCertificateHeader = (clientCertificate: string) => {
  try {
    return decodeURIComponent(clientCertificate);
  } catch {
    throw new RuleViolationError({
      message:
        "Malformed client certificate header: the value is not valid URL-encoded data. The TLS-terminating proxy must URL-encode the certificate chain it forwards."
    });
  }
};

// An identity's TLS certificate auth config: the CA a client certificate must chain to, and the names it may carry.
export class TlsCertAuth {
  private constructor(private record: TTlsCertAuthRecord) {}

  static create(
    { identityId, policy, ...settings }: TTlsCertAuthSettings & { identityId: string; policy: AccessTokenPolicy },
    now: Date = new Date()
  ): TlsCertAuth {
    return new TlsCertAuth({
      ...newAuthMethodConfigRecord(identityId, policy, now),
      encryptedCaCertificate: settings.encryptedCaCertificate,
      allowedCommonNames: settings.allowedCommonNames ?? null,
      allowedSubjectAltNames: serializeAllowedSubjectAltNames(settings.allowedSubjectAltNames) ?? null,
      verifyClientCertificateChain: settings.verifyClientCertificateChain,
      bindAccessTokenToCertificate: settings.bindAccessTokenToCertificate
    });
  }

  static restore(record: TTlsCertAuthRecord): TlsCertAuth {
    return new TlsCertAuth({
      ...record,
      encryptedCaCertificate: Buffer.from(record.encryptedCaCertificate),
      allowedCommonNames: record.allowedCommonNames ?? null,
      allowedSubjectAltNames: record.allowedSubjectAltNames ?? null,
      accessTokenTrustedIps: [...(record.accessTokenTrustedIps ?? [])]
    });
  }

  // Refuses a CA at configuration rather than at every login it would deny. Only conditions that can never
  // authenticate anyone belong here: a not yet valid CA is allowed, since an operator may be pre-provisioning the next
  // CA in a rotation.
  static assertCaCertificateUsable(caCertificate: string, now: Date = new Date()): void {
    let caCertificateX509: TNativeX509;
    try {
      caCertificateX509 = new crypto.nativeCrypto.X509Certificate(caCertificate);
    } catch {
      throw new RuleViolationError({
        message: "CA certificate could not be read. Provide a PEM-encoded X.509 certificate."
      });
    }

    const validTo = new Date(caCertificateX509.validTo);
    if (validTo < now) {
      throw new RuleViolationError({
        message: `CA certificate expired on ${validTo.toISOString()}. Provide a CA certificate that is still valid.`
      });
    }

    if (!permitsClientAuth(caCertificateX509)) {
      throw new RuleViolationError({
        message:
          "CA certificate's extended key usage does not include client authentication, so no certificate it issues could be used to log in. Provide a CA certificate that permits client authentication."
      });
    }

    const nameConstraintsProblem = findNameConstraintsProblem(caCertificateX509);
    if (nameConstraintsProblem) {
      throw new RuleViolationError({ message: nameConstraintsProblemMessage(nameConstraintsProblem) });
    }
  }

  // Whitespace differences, such as a re-wrapped PEM, do not make a different CA.
  static isSameCaCertificate(a: string, b: string): boolean {
    return normalizeCaCertificate(a) === normalizeCaCertificate(b);
  }

  get id(): string {
    return this.record.id;
  }

  get identityId(): string {
    return this.record.identityId;
  }

  get policy(): AccessTokenPolicy {
    return policyOf(this.record);
  }

  get version(): string | null {
    return this.record.version;
  }

  get encryptedCaCertificate(): Buffer {
    return this.record.encryptedCaCertificate;
  }

  // A field left out keeps its value; null clears an allow list. True when this turns certificate binding on: tokens
  // issued before carry no certificate claim, so they must not outlive the change.
  update(settings: Partial<TTlsCertAuthSettings>, policy: AccessTokenPolicy): boolean {
    const turnsBindingOn = Boolean(settings.bindAccessTokenToCertificate) && !this.record.bindAccessTokenToCertificate;
    const allowedSubjectAltNames = serializeAllowedSubjectAltNames(settings.allowedSubjectAltNames);
    this.record = {
      ...this.record,
      ...policy.toJSON(),
      encryptedCaCertificate: settings.encryptedCaCertificate ?? this.record.encryptedCaCertificate,
      allowedCommonNames:
        settings.allowedCommonNames === undefined ? this.record.allowedCommonNames : settings.allowedCommonNames,
      allowedSubjectAltNames:
        allowedSubjectAltNames === undefined ? this.record.allowedSubjectAltNames : allowedSubjectAltNames,
      verifyClientCertificateChain: settings.verifyClientCertificateChain ?? this.record.verifyClientCertificateChain,
      bindAccessTokenToCertificate: settings.bindAccessTokenToCertificate ?? this.record.bindAccessTokenToCertificate
    };
    return turnsBindingOn;
  }

  // Checks the presented chain (the client certificate header) against the configured CA, then the certificate's key
  // usage and names. A header that is not URL-encoded or carries no certificate is a RuleViolationError; every other
  // failure is a refusal.
  async verifyClientCertificate(
    caCertificate: string,
    presentedCertificates: string,
    now: Date = new Date()
  ): Promise<TTlsCertificateVerdict> {
    const presented = extractX509CertFromChain(decodeClientCertificateHeader(presentedCertificates));
    const leafPem = presented?.[0];
    if (!leafPem) throw new RuleViolationError({ message: "Missing client certificate" });

    const leaf = this.$parsePresented(leafPem, "leaf");
    if ("refusal" in leaf) return leaf;
    const { certificate } = leaf;
    const ca = new crypto.nativeCrypto.X509Certificate(caCertificate);

    const issuerRefusal = await this.$findIssuerRefusal(certificate, presented.slice(1), ca, now);
    if (issuerRefusal) return { refusal: issuerRefusal };

    // `.ca` covers certificates marked CA:TRUE; the raw comparison also covers a self-signed CA that omits basic
    // constraints.
    if (certificate.ca || certificate.raw.equals(ca.raw)) {
      return {
        refusal: {
          reasonCode: "ca_certificate_not_allowed",
          message: "Access denied: a CA certificate cannot be used as a client certificate."
        }
      };
    }

    if (!permitsClientAuth(certificate)) {
      return {
        refusal: {
          reasonCode: "client_auth_usage_not_allowed",
          message: "Access denied: the client certificate is not valid for client authentication."
        }
      };
    }

    const { allowedCommonNames, allowedSubjectAltNames } = this.record;
    if (allowedCommonNames) {
      const commonName = parseSubjectDetails(certificate.subject).CN;
      if (!allowedCommonNames.split(",").includes(commonName)) {
        return {
          refusal: {
            reasonCode: "common_name_not_allowed",
            message: "Access denied: TLS Certificate Auth common name not allowed."
          }
        };
      }
    }

    if (allowedSubjectAltNames) {
      const isAllowed = isSubjectAltNameAllowed(
        parseAllowedSubjectAltNames(allowedSubjectAltNames),
        readSubjectAltNames(certificate)
      );
      if (!isAllowed) {
        return {
          refusal: {
            reasonCode: "subject_alt_name_not_allowed",
            message: "Access denied: TLS Certificate Auth subject alternative name not allowed."
          }
        };
      }
    }

    return { certificate };
  }

  // The token's binding to the certificate it logged in with, when the config asks for one.
  confirmationFor(certificate: TNativeX509): TCertificateConfirmation | undefined {
    return this.record.bindAccessTokenToCertificate
      ? AccessTokenClaims.certificateConfirmation(certificate.raw)
      : undefined;
  }

  toJSON(): TTlsCertAuthRecord {
    return { ...this.record, accessTokenTrustedIps: [...this.record.accessTokenTrustedIps] };
  }

  private async $findIssuerRefusal(
    leaf: TNativeX509,
    intermediatePems: string[],
    ca: TNativeX509,
    now: Date
  ): Promise<TTlsCertificateRefusal | null> {
    if (this.record.verifyClientCertificateChain) {
      // Trust anchor mode: build a path from the leaf through the presented intermediates up to the configured CA,
      // so an issuer can rotate beneath a stable root (SPIRE X.509-SVID intermediates, for one).
      const presentedChain: TNativeX509[] = [];
      for (const pem of intermediatePems) {
        const parsed = this.$parsePresented(pem, "chain");
        if ("refusal" in parsed) return parsed.refusal;
        presentedChain.push(parsed.certificate);
      }
      const result = await verifyClientCertificateChain({ leaf, presentedChain, trustAnchor: ca, now });
      if (result.ok) return null;
      return {
        reasonCode: result.reasonCode,
        message:
          result.reasonCode === "ca_verification_failed" && presentedChain.length === 0
            ? `${CHAIN_FAILURE_MESSAGES.ca_verification_failed} No intermediate certificates were forwarded with the client certificate. If an intermediate CA issued it, the proxy must forward the intermediates too.`
            : CHAIN_FAILURE_MESSAGES[result.reasonCode]
      };
    }

    const result = await verifyDirectlyIssuedClientCertificate({ leaf, ca, now });
    if (result.ok) return null;
    return {
      reasonCode: result.reasonCode,
      message:
        result.reasonCode === "ca_verification_failed"
          ? "Access denied: Certificate not issued by the provided CA."
          : CHAIN_FAILURE_MESSAGES[result.reasonCode]
    };
  }

  // Refuses rather than 500s on a certificate that carries the PEM markers but will not parse, since reading it is
  // what would establish who the client is, and a refusal keeps a client probing with junk in the audit log. The
  // OpenSSL reason is logged, not returned: it describes the encoding, nothing the caller can act on.
  private $parsePresented(
    pem: string,
    role: "leaf" | "chain"
  ): { certificate: TNativeX509 } | { refusal: TTlsCertificateRefusal } {
    try {
      return { certificate: new crypto.nativeCrypto.X509Certificate(pem) };
    } catch (err) {
      logger.warn(
        err,
        `TLS certificate auth: a presented certificate could not be decoded [role=${role}] [identityId=${this.record.identityId}]`
      );
      return {
        refusal: {
          reasonCode: "certificate_decode_failed",
          message:
            role === "leaf"
              ? "Access denied: the client certificate could not be decoded."
              : "Access denied: a CA certificate in the presented chain could not be decoded."
        }
      };
    }
  }
}
