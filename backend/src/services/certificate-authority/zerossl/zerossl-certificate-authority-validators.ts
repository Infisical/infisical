import net from "node:net";

import RE2 from "re2";

import { BadRequestError } from "@app/lib/errors";
import { isFQDN } from "@app/lib/validator/validate-url";
import { CertSubjectAlternativeNameType } from "@app/services/certificate-common/certificate-constants";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import {
  TZeroSslValidityDays,
  ZEROSSL_VALIDITY_DAYS_200,
  ZEROSSL_VALIDITY_DAYS_90
} from "./zerossl-certificate-authority-enums";

const ZEROSSL_ASCII_PRINTABLE_REGEX = new RE2("^[\\x21-\\x7E]+$");
const ZEROSSL_MAX_DNS_NAME_LENGTH = 253;

const isValidZeroSslDnsName = (value: string): boolean =>
  value.length <= ZEROSSL_MAX_DNS_NAME_LENGTH &&
  ZEROSSL_ASCII_PRINTABLE_REGEX.test(value) &&
  isFQDN(value, { allow_wildcard: true });

const ZEROSSL_ALLOWED_KEY_ALGORITHMS = new Set<string>([
  CertKeyAlgorithm.RSA_2048,
  CertKeyAlgorithm.RSA_4096,
  CertKeyAlgorithm.ECDSA_P256,
  CertKeyAlgorithm.ECDSA_P384
]);

export const parseZeroSslValidityDays = (ttl: string): TZeroSslValidityDays => {
  const normalized = ttl.trim();
  if (normalized === `${ZEROSSL_VALIDITY_DAYS_90}d`) return ZEROSSL_VALIDITY_DAYS_90;
  if (normalized === `${ZEROSSL_VALIDITY_DAYS_200}d`) return ZEROSSL_VALIDITY_DAYS_200;

  throw new BadRequestError({
    message: `ZeroSSL only supports exact ${ZEROSSL_VALIDITY_DAYS_90}d or ${ZEROSSL_VALIDITY_DAYS_200}d validity periods. Received "${ttl}".`
  });
};

export type TZeroSslValidatedSan = {
  type: CertSubjectAlternativeNameType.DNS_NAME | CertSubjectAlternativeNameType.IP_ADDRESS;
  value: string;
};

export const collectZeroSslSubjects = ({
  commonName,
  altNames
}: {
  commonName?: string | null;
  altNames?: { type: CertSubjectAlternativeNameType; value: string }[];
}): { commonName: string; subjects: TZeroSslValidatedSan[] } => {
  const trimmedCn = (commonName ?? "").trim();
  const subjects: TZeroSslValidatedSan[] = [];
  const seen = new Set<string>();

  const pushSubject = (
    type: CertSubjectAlternativeNameType.DNS_NAME | CertSubjectAlternativeNameType.IP_ADDRESS,
    rawValue: string
  ) => {
    const value = rawValue.trim();
    if (!value) return;
    if (type === CertSubjectAlternativeNameType.DNS_NAME && !isValidZeroSslDnsName(value)) {
      throw new BadRequestError({
        message: `ZeroSSL requires valid DNS hostnames or IPv4 addresses; received "${value}".`
      });
    }
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    subjects.push({ type, value });
  };

  if (trimmedCn) {
    if (net.isIPv6(trimmedCn)) {
      throw new BadRequestError({
        message: `ZeroSSL does not support IPv6 addresses ("${trimmedCn}"). Use an IPv4 address or DNS name.`
      });
    }
    const cnType = net.isIPv4(trimmedCn)
      ? CertSubjectAlternativeNameType.IP_ADDRESS
      : CertSubjectAlternativeNameType.DNS_NAME;
    pushSubject(cnType, trimmedCn);
  }

  for (const san of altNames ?? []) {
    if (
      san.type !== CertSubjectAlternativeNameType.DNS_NAME &&
      san.type !== CertSubjectAlternativeNameType.IP_ADDRESS
    ) {
      throw new BadRequestError({
        message: `ZeroSSL only supports DNS name and IPv4 address SANs; received a ${san.type} SAN ("${san.value}").`
      });
    }
    const value = san.value.trim();
    if (san.type === CertSubjectAlternativeNameType.IP_ADDRESS) {
      if (net.isIPv6(value) || !net.isIPv4(value)) {
        throw new BadRequestError({
          message: `ZeroSSL only supports IPv4 addresses for IP SANs; received "${value}".`
        });
      }
      pushSubject(CertSubjectAlternativeNameType.IP_ADDRESS, value);
    } else {
      if (net.isIPv6(value)) {
        throw new BadRequestError({
          message: `ZeroSSL does not support IPv6 addresses ("${value}").`
        });
      }
      pushSubject(
        net.isIPv4(value) ? CertSubjectAlternativeNameType.IP_ADDRESS : CertSubjectAlternativeNameType.DNS_NAME,
        value
      );
    }
  }

  if (subjects.length === 0) {
    throw new BadRequestError({
      message: "ZeroSSL requires at least one DNS name or IPv4 address in the common name or SANs."
    });
  }

  const hasWildcard = subjects.some(
    (entry) => entry.type === CertSubjectAlternativeNameType.DNS_NAME && entry.value.startsWith("*.")
  );
  if (hasWildcard && subjects.length > 1) {
    throw new BadRequestError({
      message:
        "ZeroSSL does not allow wildcard domains to be combined with additional domains in a multi-domain certificate."
    });
  }

  return {
    commonName: subjects[0].value,
    subjects
  };
};

export const validateZeroSslIssuanceInputs = ({
  keyAlgorithm,
  altNames,
  commonName,
  ttl
}: {
  keyAlgorithm?: string | null;
  altNames?: { type: CertSubjectAlternativeNameType; value: string }[];
  commonName?: string | null;
  ttl?: string | null;
}) => {
  if (keyAlgorithm && !ZEROSSL_ALLOWED_KEY_ALGORITHMS.has(keyAlgorithm)) {
    throw new BadRequestError({
      message: `ZeroSSL only supports RSA_2048, RSA_4096, EC_prime256v1, and EC_secp384r1 key algorithms. Received "${keyAlgorithm}".`
    });
  }

  parseZeroSslValidityDays(ttl ?? "");

  collectZeroSslSubjects({ commonName, altNames });
};
