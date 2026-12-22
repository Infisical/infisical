import { AsnConvert } from "@peculiar/asn1-schema";
import { CertificatePolicies, PolicyInformation } from "@peculiar/asn1-x509";
import * as x509 from "@peculiar/x509";
import * as asn1js from "asn1js";
import RE2 from "re2";

import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { isValidSid, SID_PATTERN } from "@app/lib/windows-sid/windows-sid-fns";

import { matchesNormalizedPattern, quotePolicyValues } from "../certificate-policy/certificate-policy-fns";
import {
  CERT_EXTENSION_OID_PATTERN_SOURCE,
  CertExtensionCriticality,
  certificateExtensionOidSchema,
  CUSTOM_EXTENSION_PRESET_OIDS,
  ISSUER_GENERATED_CERT_EXTENSION_OID_LABELS,
  MAX_CERT_EXTENSION_OID_LENGTH,
  MAX_CUSTOM_EXTENSION_VALUE_BYTES,
  MAX_CUSTOM_EXTENSIONS_PER_AWS_PCA_PROFILE,
  RESERVED_CERT_EXTENSION_OID_MESSAGES,
  RESERVED_CERT_EXTENSION_OID_PREFIXES
} from "./certificate-constants";
import { TCertificateSource, toX509Certificate } from "./certificate-parse-utils";

export type TIssuedCustomExtension = {
  oid: string;
  critical: boolean;
  value: string;
  displayValue?: string;
  issuerAdded?: boolean;
};

export type TResolvedCustomExtension = TIssuedCustomExtension;

export type TCustomExtensionRule = {
  oid: string;
  label?: string;
  critical?: CertExtensionCriticality;
  allowed?: string[];
  required?: string[];
  denied?: string[];
};

export type TProfileCustomExtension = {
  oid: string;
  label?: string;
  critical?: boolean;
  value?: string;
};

export type TRequestCustomExtension = {
  oid: string;
  value?: string;
  critical?: boolean;
};

type TCustomExtensionPreset = {
  critical: boolean;
  validateInput: (value: string) => string | null;
  encode: (value: string) => Buffer;
  describe: (der: Buffer) => string | null;
};

const TEMPLATE_INFORMATION_PATTERN = new RE2(
  `^(${CERT_EXTENSION_OID_PATTERN_SOURCE}):(0|[1-9][0-9]{0,4})(\\.(0|[1-9][0-9]{0,4}))?$`
);

const toDerBuffer = (schema: { toBER: (sizeOnly?: boolean) => ArrayBuffer }): Buffer =>
  Buffer.from(new Uint8Array(schema.toBER(false)));

const parseSingleDerValue = (der: Buffer): asn1js.AsnType | null => {
  try {
    const { offset, result } = asn1js.fromBER(der);
    if (offset === -1 || offset !== der.length) return null;
    return result;
  } catch {
    return null;
  }
};

const encodeNtdsSid = (sid: string): Buffer => {
  const otherName = new asn1js.Sequence({
    value: [
      new asn1js.ObjectIdentifier({ value: `${CUSTOM_EXTENSION_PRESET_OIDS.NTDS_SID}.1` }),
      new asn1js.Constructed({
        idBlock: { tagClass: 3, tagNumber: 0 },
        value: [new asn1js.OctetString({ valueHex: new TextEncoder().encode(sid).buffer as ArrayBuffer })]
      })
    ]
  });

  return toDerBuffer(
    new asn1js.Sequence({
      value: [new asn1js.Constructed({ idBlock: { tagClass: 3, tagNumber: 0 }, value: otherName.valueBlock.value })]
    })
  );
};

const describeNtdsSid = (der: Buffer): string | null => {
  const parsed = parseSingleDerValue(der);
  if (!(parsed instanceof asn1js.Sequence)) return null;

  const generalName = parsed.valueBlock.value[0];
  if (!(generalName instanceof asn1js.Constructed)) return null;

  const [typeId, tagged] = generalName.valueBlock.value;
  if (!(typeId instanceof asn1js.ObjectIdentifier)) return null;
  if (typeId.valueBlock.toString() !== `${CUSTOM_EXTENSION_PRESET_OIDS.NTDS_SID}.1`) return null;
  if (!(tagged instanceof asn1js.Constructed)) return null;

  const octets = tagged.valueBlock.value[0];
  if (!(octets instanceof asn1js.OctetString)) return null;

  const sid = Buffer.from(octets.valueBlock.valueHexView).toString("utf8");
  return SID_PATTERN.test(sid) ? sid : null;
};

const describeTemplateInformation = (der: Buffer): string | null => {
  const parsed = parseSingleDerValue(der);
  if (!(parsed instanceof asn1js.Sequence)) return null;

  const [templateOid, major, minor] = parsed.valueBlock.value;
  if (!(templateOid instanceof asn1js.ObjectIdentifier)) return null;
  if (!(major instanceof asn1js.Integer)) return null;

  const base = `${templateOid.valueBlock.toString()}:${major.valueBlock.valueDec}`;
  return minor instanceof asn1js.Integer ? `${base}.${minor.valueBlock.valueDec}` : base;
};

type TAsn1StringType = new (params: { value: string }) => asn1js.AsnType;

const asn1StringPreset = ({
  Type,
  validateInput,
  critical = false
}: {
  Type: TAsn1StringType;
  validateInput: (value: string) => string | null;
  critical?: boolean;
}): TCustomExtensionPreset => ({
  critical,
  validateInput,
  encode: (value) => toDerBuffer(new Type({ value })),
  describe: (der) => {
    const parsed = parseSingleDerValue(der);
    return parsed instanceof Type ? (parsed as unknown as { valueBlock: { value: string } }).valueBlock.value : null;
  }
});

// RFC 7633 TLS Feature, a SEQUENCE OF INTEGER. Without a preset its DER reads back as nothing a
// request can carry, so a renewal would silently drop must-staple and issue a weaker certificate.
const TLS_FEATURE_PATTERN = new RE2("^[0-9]{1,5}(,[0-9]{1,5})*$");

const encodeTlsFeature = (value: string): Buffer =>
  toDerBuffer(
    new asn1js.Sequence({
      value: value.split(",").map((entry) => new asn1js.Integer({ value: Number(entry.trim()) }))
    })
  );

const describeTlsFeature = (der: Buffer): string | null => {
  const parsed = parseSingleDerValue(der);
  if (!(parsed instanceof asn1js.Sequence)) return null;

  const features = parsed.valueBlock.value;
  if (!features.length || !features.every((entry) => entry instanceof asn1js.Integer)) return null;

  return features.map((entry) => (entry as asn1js.Integer).valueBlock.valueDec).join(",");
};

// Microsoft Application Policies use the Certificate Policies syntax, with one OID and no qualifiers per entry.
const APPLICATION_POLICIES_PATTERN = new RE2(
  `^${CERT_EXTENSION_OID_PATTERN_SOURCE}(,${CERT_EXTENSION_OID_PATTERN_SOURCE})*$`
);
const MAX_APPLICATION_POLICIES = 20;
// asn1js encodes numbers from 2^49 up as an empty OID, so cap them at 32 bits, as node-forge does.
const MAX_APPLICATION_POLICY_OID_NUMBER = 4294967295;

const validateApplicationPolicies = (value: string): string | null => {
  if (!APPLICATION_POLICIES_PATTERN.test(value)) {
    return "Value must be a comma-separated list of object identifiers with no spaces, for example 1.3.6.1.5.5.7.3.1,1.3.6.1.5.5.7.3.2";
  }

  const oids = value.split(",");
  if (oids.length > MAX_APPLICATION_POLICIES) {
    return `Application policies can list at most ${MAX_APPLICATION_POLICIES} object identifiers`;
  }

  if (oids.some((oid) => !certificateExtensionOidSchema.safeParse(oid).success)) {
    return `Each object identifier must be at most ${MAX_CERT_EXTENSION_OID_LENGTH} characters, and its second number must be 39 or lower when it starts with 0 or 1`;
  }

  if (oids.some((oid) => oid.split(".").some((part) => Number(part) > MAX_APPLICATION_POLICY_OID_NUMBER))) {
    return `Each number in an object identifier must be ${MAX_APPLICATION_POLICY_OID_NUMBER} or lower`;
  }

  const duplicate = oids.find((oid, index) => oids.indexOf(oid) !== index);
  if (duplicate) return `Object identifier ${duplicate} is listed more than once`;

  return null;
};

const encodeApplicationPolicies = (value: string): Buffer =>
  Buffer.from(
    AsnConvert.serialize(
      new CertificatePolicies(value.split(",").map((policyIdentifier) => new PolicyInformation({ policyIdentifier })))
    )
  );

const describeApplicationPolicies = (der: Buffer): string | null => {
  const policies = AsnConvert.parse(der, CertificatePolicies);
  if (!policies.length || policies.some((policy) => policy.policyQualifiers)) return null;
  return policies.map((policy) => policy.policyIdentifier).join(",");
};

export const CUSTOM_EXTENSION_PRESETS_BY_OID: Record<string, TCustomExtensionPreset> = {
  [CUSTOM_EXTENSION_PRESET_OIDS.TLS_FEATURE]: {
    critical: false,
    validateInput: (value) =>
      TLS_FEATURE_PATTERN.test(value)
        ? null
        : "Value must be a comma-separated list of TLS feature numbers, for example 5 for OCSP must-staple",
    encode: encodeTlsFeature,
    describe: describeTlsFeature
  },
  [CUSTOM_EXTENSION_PRESET_OIDS.NTDS_SID]: {
    critical: false,
    validateInput: (value) =>
      isValidSid(value)
        ? null
        : "Value must be a security identifier as Active Directory shows it, with no leading zeros and each sub-authority at most 4294967295, for example S-1-5-21-1004336348-1177238915-682003330-1103",
    encode: encodeNtdsSid,
    describe: describeNtdsSid
  },
  [CUSTOM_EXTENSION_PRESET_OIDS.MS_CERTIFICATE_TEMPLATE_NAME]: asn1StringPreset({
    Type: asn1js.BmpString,
    validateInput: (value) => {
      if (!value.length) return "Value must be a certificate template name";
      if (value.length > 64) return "Template name cannot exceed 64 characters";
      if (Array.from(value).some((character) => (character.codePointAt(0) ?? 0) > 0xffff)) {
        return "Template name cannot contain characters outside the basic multilingual plane";
      }
      return null;
    }
  }),
  [CUSTOM_EXTENSION_PRESET_OIDS.MS_CERTIFICATE_TEMPLATE_INFORMATION]: {
    critical: false,
    validateInput: (value) =>
      TEMPLATE_INFORMATION_PATTERN.test(value)
        ? null
        : "Value must be the template OID, a colon, then the version, for example 1.3.6.1.4.1.311.21.8.1.2:100.3",
    encode: (value) => {
      const match = TEMPLATE_INFORMATION_PATTERN.exec(value);
      if (!match) throw new BadRequestError({ message: "Certificate template information value is malformed" });

      const [, templateOid, , , major, , minor] = match;
      return toDerBuffer(
        new asn1js.Sequence({
          value: [
            new asn1js.ObjectIdentifier({ value: templateOid }),
            new asn1js.Integer({ value: Number(major) }),
            ...(minor === undefined ? [] : [new asn1js.Integer({ value: Number(minor) })])
          ]
        })
      );
    },
    describe: describeTemplateInformation
  },
  [CUSTOM_EXTENSION_PRESET_OIDS.MS_APPLICATION_POLICIES]: {
    critical: false,
    validateInput: validateApplicationPolicies,
    encode: encodeApplicationPolicies,
    describe: describeApplicationPolicies
  }
};

export const isReservedExtensionOid = (oid: string): boolean =>
  RESERVED_CERT_EXTENSION_OID_PREFIXES.some((prefix) => oid.startsWith(prefix)) ||
  Object.hasOwn(RESERVED_CERT_EXTENSION_OID_MESSAGES, oid);

export const isIssuerGeneratedExtensionOid = (oid: string): boolean =>
  Object.hasOwn(ISSUER_GENERATED_CERT_EXTENSION_OID_LABELS, oid);

export const describeReservedExtensionOid = (oid: string): string =>
  RESERVED_CERT_EXTENSION_OID_MESSAGES[oid] ??
  `OID ${oid} is a standard X.509 extension that Infisical manages, so it cannot be used as a custom extension.`;

const getCustomExtensionPreset = (oid: string): TCustomExtensionPreset | undefined =>
  Object.hasOwn(CUSTOM_EXTENSION_PRESETS_BY_OID, oid) ? CUSTOM_EXTENSION_PRESETS_BY_OID[oid] : undefined;

export const validateCustomExtensionValue = (oid: string, value: string): string | null => {
  const preset = getCustomExtensionPreset(oid);
  if (preset) return preset.validateInput(value);
  if (!value.length) return "Value cannot be empty";
  if (Buffer.byteLength(value, "utf8") > MAX_CUSTOM_EXTENSION_VALUE_BYTES) {
    return `Value cannot exceed ${MAX_CUSTOM_EXTENSION_VALUE_BYTES} bytes`;
  }
  return null;
};

export const findPresetCriticalityError = ({ oid, critical }: TProfileCustomExtension): string | null => {
  const preset = getCustomExtensionPreset(oid);
  if (!preset || critical === undefined || critical === preset.critical) return null;
  return `Custom extension '${oid}' is always emitted as ${preset.critical ? "critical" : "non-critical"}, so its criticality cannot be set.`;
};

export const encodeCustomExtensionValue = (oid: string, value: string): string => {
  const preset = getCustomExtensionPreset(oid);
  if (preset) return preset.encode(value).toString("base64");
  return toDerBuffer(new asn1js.Utf8String({ value })).toString("base64");
};

export const describeCustomExtensionValue = (oid: string, base64Value: string): string | null => {
  const preset = getCustomExtensionPreset(oid);
  const der = Buffer.from(base64Value, "base64");

  if (!preset) {
    const parsed = parseSingleDerValue(der);
    return parsed instanceof asn1js.Utf8String ? parsed.valueBlock.value : null;
  }

  try {
    const described = preset.describe(der);
    if (described === null) return null;
    return preset.encode(described).equals(der) ? described : null;
  } catch {
    return null;
  }
};

export const parseCustomExtensionsFromCertificate = (source: TCertificateSource): TIssuedCustomExtension[] => {
  let certificate: x509.X509Certificate;
  try {
    certificate = toX509Certificate(source);
  } catch {
    return [];
  }

  return certificate.extensions
    .filter((extension) => !isReservedExtensionOid(extension.type))
    .map((extension) => ({
      oid: extension.type,
      critical: extension.critical,
      value: Buffer.from(new Uint8Array(extension.value)).toString("base64")
    }))
    .sort((a, b) => a.oid.localeCompare(b.oid));
};

const withDisplayValue = (extensions: TIssuedCustomExtension[]): TIssuedCustomExtension[] =>
  extensions.map((extension) => ({
    ...extension,
    displayValue: describeCustomExtensionValue(extension.oid, extension.value) ?? undefined
  }));

export const parseIssuedCustomExtensions = (
  certificate: TCertificateSource,
  resolved?: TResolvedCustomExtension[]
): TIssuedCustomExtension[] => {
  if (!resolved?.length) return [];
  const resolvedOids = new Set(resolved.map((extension) => extension.oid));

  return withDisplayValue(
    parseCustomExtensionsFromCertificate(certificate).filter((extension) => resolvedOids.has(extension.oid))
  );
};

export const parseImportedCustomExtensions = (certificate: TCertificateSource): TIssuedCustomExtension[] =>
  withDisplayValue(parseCustomExtensionsFromCertificate(certificate));

export const parseExternallyIssuedCustomExtensions = (
  certificate: TCertificateSource,
  requested?: TResolvedCustomExtension[]
): TIssuedCustomExtension[] => {
  const requestedByOid = new Map((requested ?? []).map((extension) => [extension.oid, extension]));

  return withDisplayValue(
    parseCustomExtensionsFromCertificate(certificate).map((extension) => {
      const asked = requestedByOid.get(extension.oid);
      const issuedAsAsked = asked && asked.value === extension.value && asked.critical === extension.critical;

      return issuedAsAsked ? extension : { ...extension, issuerAdded: true };
    })
  );
};

export type TCsrCustomExtensionMismatch = { oid: string; reason: "missing" | "value" | "criticality" };

export const findCsrCustomExtensionMismatch = (
  csr: x509.Pkcs10CertificateRequest,
  resolved?: TResolvedCustomExtension[]
): TCsrCustomExtensionMismatch | null => {
  if (!resolved?.length) return null;

  const inCsr = new Map(
    csr.extensions.map((entry) => [
      entry.type,
      { value: Buffer.from(new Uint8Array(entry.value)).toString("base64"), critical: entry.critical }
    ])
  );

  for (const extension of resolved) {
    const found = inCsr.get(extension.oid);
    if (!found) return { oid: extension.oid, reason: "missing" };
    if (found.value !== extension.value) return { oid: extension.oid, reason: "value" };
    if (found.critical !== extension.critical) return { oid: extension.oid, reason: "criticality" };
  }

  return null;
};

export const findUnsatisfiedCustomExtensionOids = (
  certificate: Buffer,
  resolved?: TResolvedCustomExtension[]
): string[] => {
  if (!resolved?.length) return [];
  const issuedByOid = new Map(
    parseCustomExtensionsFromCertificate(certificate).map((extension) => [extension.oid, extension])
  );
  return resolved
    .filter((extension) => {
      const issued = issuedByOid.get(extension.oid);
      return !issued || issued.value !== extension.value || issued.critical !== extension.critical;
    })
    .map((extension) => extension.oid);
};

export const readStoredCustomExtensions = (stored: unknown): TResolvedCustomExtension[] =>
  (stored as TResolvedCustomExtension[] | null) ?? [];

export const toRequestCustomExtensions = (stored: unknown): TRequestCustomExtension[] =>
  readStoredCustomExtensions(stored)
    .filter((extension) => !extension.issuerAdded && !isIssuerGeneratedExtensionOid(extension.oid))
    .flatMap((extension) => {
      const value = describeCustomExtensionValue(extension.oid, extension.value);
      if (value === null) {
        if (extension.critical) {
          throw new BadRequestError({
            message: `Critical custom extension '${extension.oid}' on this certificate cannot be read back into a value a new request can carry, so reissuing it would drop a constraint relying parties must enforce. Issue a new certificate, or renew from a certificate signing request that carries the extension.`
          });
        }

        logger?.warn(
          `Custom extension cannot be read back into a value a request can carry, so it is omitted [oid=${extension.oid}]`
        );
        return [];
      }

      return [{ oid: extension.oid, value, critical: extension.critical }];
    });

export const assertAwsPcaCustomExtensionLimit = (count: number): void => {
  if (count > MAX_CUSTOM_EXTENSIONS_PER_AWS_PCA_PROFILE) {
    throw new BadRequestError({
      message: `AWS Private CA accepts at most ${MAX_CUSTOM_EXTENSIONS_PER_AWS_PCA_PROFILE} custom extensions on a certificate, and this request resolved to ${count}.`
    });
  }
};

export const appendCustomExtensions = (extensions: x509.Extension[], resolved: TIssuedCustomExtension[] = []): void => {
  for (const extension of resolved) {
    if (extensions.some((existing) => existing.type === extension.oid)) {
      throw new BadRequestError({
        message: `Custom extension '${extension.oid}' collides with an extension this certificate authority manages. Remove it from the certificate profile.`
      });
    }
    extensions.push(new x509.Extension(extension.oid, extension.critical, Buffer.from(extension.value, "base64")));
  }
};

const ALLOW_ANY_RULE: TCustomExtensionRule = { oid: "", allowed: ["*"] };

const matchesAnyPattern = (value: string, patterns: string[]) =>
  patterns.some((pattern) => matchesNormalizedPattern(value, pattern));

const buildRuleLookup = (rules?: TCustomExtensionRule[] | null) => {
  if (rules === undefined || rules === null) return null;
  return new Map(rules.map((rule) => [rule.oid, rule]));
};

const resolveCriticality = ({
  oid,
  rule,
  declaration,
  requested,
  hasValue
}: {
  oid: string;
  rule: TCustomExtensionRule;
  declaration: TProfileCustomExtension;
  requested?: TRequestCustomExtension;
  hasValue: boolean;
}): { critical: boolean; errors: string[] } => {
  const preset = getCustomExtensionPreset(oid);

  const fixed = (critical: boolean, reason: string, asked = [declaration.critical, requested?.critical]) => {
    const contested = asked.some((value) => value !== undefined && value !== critical);
    return {
      critical,
      errors: contested ? [`Custom extension '${oid}' ${reason}, so its criticality cannot be set.`] : []
    };
  };

  if (preset) {
    const presetCriticality = preset.critical ? "critical" : "non-critical";
    const reason = `is always emitted as ${presetCriticality}`;
    // Profiles and rules saved before this OID became a preset can still carry the opposite criticality.
    // They only matter when the extension is emitted; a request that sets it is refused either way.
    if (!hasValue) {
      return fixed(preset.critical, reason, [requested?.critical]);
    }
    if (rule.critical && (rule.critical === CertExtensionCriticality.CRITICAL) !== preset.critical) {
      return {
        critical: preset.critical,
        errors: [
          `Custom extension '${oid}' is always emitted as ${presetCriticality}, but this policy's rule for it sets a different criticality. Save the policy again without a criticality on that rule.`
        ]
      };
    }
    return fixed(preset.critical, reason);
  }

  if (rule.critical) {
    const critical = rule.critical === CertExtensionCriticality.CRITICAL;
    return fixed(critical, `must be emitted as ${critical ? "critical" : "non-critical"} by this policy`);
  }

  if (requested?.critical !== undefined) {
    return { critical: requested.critical, errors: [] };
  }

  return {
    critical: declaration.critical ?? false,
    errors: []
  };
};

// Order means nothing in an Application policies list, so each OID is checked on its own, the way
// extended key usage rules check each usage.
// Rules saved before Application policies became a preset matched the whole value, so an entry can still hold
// several OIDs. It would never match a single OID, and a denied one would stop blocking anything.
const findMultiOidEntriesError = (oid: string, rule: TCustomExtensionRule) => {
  const multiOidEntries = [...(rule.denied ?? []), ...(rule.required ?? []), ...(rule.allowed ?? [])].filter(
    (pattern) => pattern.includes(",")
  );
  return multiOidEntries.length
    ? `This policy's rule for custom extension '${oid}' lists ${quotePolicyValues(multiOidEntries)}, but each entry must be a single OID. Edit the policy so each entry is one OID, then save it.`
    : null;
};

const findApplicationPoliciesRuleError = (oid: string, displayValue: string, rule: TCustomExtensionRule) => {
  const listed = displayValue.split(",");
  const denied = rule.denied ?? [];
  const required = rule.required ?? [];
  const accepted = [...required, ...(rule.allowed ?? [])];

  const multiOidEntriesError = findMultiOidEntriesError(oid, rule);
  if (multiOidEntriesError) return multiOidEntriesError;

  const deniedOids = listed.filter((item) => matchesAnyPattern(item, denied));
  if (deniedOids.length) {
    return `Custom extension '${oid}' lists ${quotePolicyValues(deniedOids)}, which this policy denies. Denied values: ${quotePolicyValues(denied)}`;
  }

  const missing = required.filter((pattern) => !listed.some((item) => matchesNormalizedPattern(item, pattern)));
  if (missing.length) {
    return `Custom extension '${oid}' does not list ${quotePolicyValues(missing)}, which this policy requires.`;
  }

  const notAllowed = accepted.length ? listed.filter((item) => !matchesAnyPattern(item, accepted)) : [];
  if (notAllowed.length) {
    return `Custom extension '${oid}' lists ${quotePolicyValues(notAllowed)}, which this policy does not allow. Allowed values: ${quotePolicyValues(accepted)}`;
  }

  return null;
};

export const findCustomExtensionRuleValueError = (
  oid: string,
  displayValue: string,
  rule: TCustomExtensionRule
): string | null => {
  if (oid === CUSTOM_EXTENSION_PRESET_OIDS.MS_APPLICATION_POLICIES) {
    return findApplicationPoliciesRuleError(oid, displayValue, rule);
  }

  const denied = rule.denied ?? [];
  const required = rule.required ?? [];
  const allowed = rule.allowed ?? [];

  if (matchesAnyPattern(displayValue, denied)) {
    return `Custom extension '${oid}' value '${displayValue}' is denied by this policy. Denied values: ${quotePolicyValues(denied)}`;
  }

  const satisfiesRequired = required.length > 0 && matchesAnyPattern(displayValue, required);
  if (required.length > 0 && !satisfiesRequired) {
    return `Custom extension '${oid}' value '${displayValue}' does not match any value required by this policy: ${quotePolicyValues(required)}`;
  }

  if (!satisfiesRequired && allowed.length > 0 && !matchesAnyPattern(displayValue, allowed)) {
    return `Custom extension '${oid}' value '${displayValue}' is not allowed by this policy. Allowed values: ${quotePolicyValues(allowed)}`;
  }

  return null;
};

const UNRELATED_COMPUTER_SIDS = ["S-1-5-21-1-2-5-1125", "S-1-5-21-4067890-3467890-9876043-36789"];

const isMatchAnyPattern = (pattern: string) => /^\*+$/.test(pattern.trim());

const acceptsEveryValue = (rule: TCustomExtensionRule) => {
  if (rule.denied?.length) return false;
  if (rule.required?.length) return rule.required.some(isMatchAnyPattern);
  return !rule.allowed?.length || rule.allowed.some(isMatchAnyPattern);
};

export const findMicrosoftAutoenrollmentRuleProblems = (rules: TCustomExtensionRule[] | null | undefined) => {
  const rulesByOid = buildRuleLookup(rules);
  if (!rulesByOid) return [];

  const sidOid = CUSTOM_EXTENSION_PRESET_OIDS.NTDS_SID;
  const templateOid = CUSTOM_EXTENSION_PRESET_OIDS.MS_CERTIFICATE_TEMPLATE_INFORMATION;
  const problems: string[] = [];
  const missingOids = [sidOid, templateOid].filter((oid) => !rulesByOid.has(oid));
  if (missingOids.length) {
    problems.push(`Allow ${missingOids.join(" and ")} in the policy's custom extension rules.`);
  }
  const sidRule = rulesByOid.get(sidOid);
  if (
    sidRule &&
    (sidRule.denied ?? []).some((pattern) =>
      UNRELATED_COMPUTER_SIDS.every((sid) => matchesNormalizedPattern(sid, pattern))
    )
  ) {
    problems.push(`The rule for ${sidOid} denies every value, so no computer could enroll.`);
  }
  const templateRule = rulesByOid.get(templateOid);
  if (templateRule && !acceptsEveryValue(templateRule)) {
    problems.push(
      `The rule for ${templateOid} must allow any value (*), because its value changes each time the method's settings are saved or computers are re-enrolled.`
    );
  }
  return problems;
};

const findIssuerAddedExtensionErrors = (
  issuerAddedExtensions: TResolvedCustomExtension[],
  rulesByOid: Map<string, TCustomExtensionRule> | null
) =>
  issuerAddedExtensions.flatMap((extension) => {
    if (!rulesByOid) return [];
    const rule = rulesByOid.get(extension.oid);
    if (!rule) {
      return [
        `Custom extension '${extension.oid}' is always added to these certificates, but this policy's custom extension rules don't allow it. Add a rule for '${extension.oid}' to the policy.`
      ];
    }
    const displayValue = describeCustomExtensionValue(extension.oid, extension.value);
    if (displayValue === null) {
      return [`Custom extension '${extension.oid}' added by the issuer cannot be checked against this policy.`];
    }
    const error = findCustomExtensionRuleValueError(extension.oid, displayValue, rule);
    return error ? [error] : [];
  });

export const resolveCustomExtensions = ({
  declarations,
  rules,
  requestExtensions,
  skipRequired = false,
  issuerAddedExtensions = []
}: {
  declarations?: TProfileCustomExtension[] | null;
  rules?: TCustomExtensionRule[] | null;
  requestExtensions?: TRequestCustomExtension[];
  skipRequired?: boolean;
  issuerAddedExtensions?: TResolvedCustomExtension[];
}): { extensions: TResolvedCustomExtension[]; errors: string[] } => {
  const rulesByOid = buildRuleLookup(rules);
  const issuerAddedOids = issuerAddedExtensions.map((extension) => extension.oid);
  const errors: string[] = findIssuerAddedExtensionErrors(issuerAddedExtensions, rulesByOid);
  const extensions: TResolvedCustomExtension[] = [];
  const resolvedOids = new Set<string>();

  const declarationByOid = new Map((declarations ?? []).map((declaration) => [declaration.oid, declaration]));
  const requestedByOid = new Map((requestExtensions ?? []).map((requested) => [requested.oid, requested]));
  const resolvableOids = [...new Set([...declarationByOid.keys(), ...requestedByOid.keys()])];

  for (const oid of resolvableOids) {
    if (isReservedExtensionOid(oid)) {
      errors.push(describeReservedExtensionOid(oid));
      // eslint-disable-next-line no-continue
      continue;
    }

    const declaration = declarationByOid.get(oid) ?? { oid };
    const rule = rulesByOid === null ? ALLOW_ANY_RULE : rulesByOid.get(oid);
    if (!rule) {
      errors.push(`Custom extension '${oid}' is not allowed by this policy.`);
      // eslint-disable-next-line no-continue
      continue;
    }

    const requested = requestedByOid.get(oid);
    const displayValue = requested?.value ?? declaration.value;
    const criticality = resolveCriticality({
      oid,
      rule,
      declaration,
      requested,
      hasValue: displayValue !== undefined
    });
    errors.push(...criticality.errors);
    if (criticality.errors.length) {
      // eslint-disable-next-line no-continue
      continue;
    }

    if (displayValue === undefined) {
      // eslint-disable-next-line no-continue
      continue;
    }

    const isFromRequest = requested?.value !== undefined;
    const invalid = validateCustomExtensionValue(oid, displayValue);
    if (invalid) {
      errors.push(
        isFromRequest
          ? `Custom extension '${oid}' in the request is invalid. ${invalid}`
          : `Custom extension '${oid}' value is invalid. ${invalid}`
      );
      // eslint-disable-next-line no-continue
      continue;
    }

    const ruleError = findCustomExtensionRuleValueError(oid, displayValue, rule);
    if (ruleError) {
      errors.push(ruleError);
      // eslint-disable-next-line no-continue
      continue;
    }

    resolvedOids.add(oid);
    extensions.push({
      oid,
      critical: criticality.critical,
      value: encodeCustomExtensionValue(oid, displayValue),
      displayValue
    });
  }

  if (!skipRequired && rulesByOid !== null) {
    for (const rule of rulesByOid.values()) {
      if (!rule.required?.length || issuerAddedOids.includes(rule.oid)) {
        // eslint-disable-next-line no-continue
        continue;
      }
      if (!resolvedOids.has(rule.oid)) {
        const isApplicationPolicies = rule.oid === CUSTOM_EXTENSION_PRESET_OIDS.MS_APPLICATION_POLICIES;
        const multiOidEntriesError = isApplicationPolicies ? findMultiOidEntriesError(rule.oid, rule) : null;
        const requirement = isApplicationPolicies
          ? `listing ${quotePolicyValues(rule.required)}`
          : `matching one of: ${quotePolicyValues(rule.required)}`;
        const message =
          multiOidEntriesError ??
          `This policy requires custom extension '${rule.oid}' ${requirement}. Supply it on the request.`;
        if (!errors.includes(message)) errors.push(message);
      }
    }
  }

  extensions.sort((a, b) => a.oid.localeCompare(b.oid));

  return {
    extensions: [
      ...extensions.filter((extension) => !issuerAddedOids.includes(extension.oid)),
      ...issuerAddedExtensions
    ],
    errors
  };
};
