import { useState } from "react";

import {
  type CertSubjectAlternativeNameType,
  CertSubjectAttributeType
} from "@app/helpers/certificateConstants";
import {
  buildPolicyRules,
  evaluateCustomExtensions,
  evaluateSubjectStep,
  getValidityHint,
  normalizeSanValue,
  type TCustomExtensionDeclaration,
  validateTtlAgainstPolicy
} from "@app/helpers/certificatePolicyGuidance";
import {
  getProfileReferenceSans,
  isValidSanValue,
  type SubjectAltName,
  type SubjectAttribute
} from "@app/helpers/certificateUtils";
import type { TCertificatePolicy } from "@app/hooks/api/certificatePolicies/types";
import type { TCertificateProfileDefaults } from "@app/hooks/api/certificateProfiles/types";

import { ruleKey } from "../policy-model";

export type Keyed<T> = T & { key: string };
export type SubjectRow = Keyed<SubjectAttribute>;
export type SanRow = Keyed<SubjectAltName>;
export type ExtensionRow = Keyed<{ oid: string; value: string; critical?: boolean }>;

export type RequestErrors = Partial<Record<string, string>>;

export const keyed = <T extends object>(rows: (T & { key?: string })[]): Keyed<T>[] =>
  rows.map((row) => (row.key ? (row as Keyed<T>) : { ...row, key: ruleKey() }));

export const withCommonNameSans = ({
  rows,
  subjectAttributes,
  defaults,
  dismissedTypes,
  maxSans
}: {
  rows: SanRow[];
  subjectAttributes: SubjectAttribute[];
  defaults?: TCertificateProfileDefaults | null;
  dismissedTypes: CertSubjectAlternativeNameType[];
  maxSans?: number | null;
}): SanRow[] => {
  const commonName =
    subjectAttributes
      .find((attr) => attr.type === CertSubjectAttributeType.COMMON_NAME)
      ?.value.trim() ?? "";
  if (!commonName) return rows;
  const isListed = (type: CertSubjectAlternativeNameType) =>
    rows.some(
      (san) =>
        san.type === type &&
        normalizeSanValue(san.value.trim(), type) === normalizeSanValue(commonName, type)
    );
  const dismissed = new Set(dismissedTypes);
  const commonNameRows: SanRow[] = getProfileReferenceSans(defaults)
    .filter(
      ({ type }) => !dismissed.has(type) && isValidSanValue(type, commonName) && !isListed(type)
    )
    .slice(0, typeof maxSans === "number" ? Math.max(0, maxSans - rows.length) : undefined)
    .map(({ type }) => ({
      key: `common-name-${type}`,
      type,
      value: commonName,
      isFromCommonName: true
    }));
  return [...rows, ...commonNameRows];
};

export const resetSpentCommonNameDismissals = <
  T extends {
    subjectAltNames: SanRow[];
    subjectAttributes: SubjectAttribute[];
    dismissedCommonNameSanTypes: CertSubjectAlternativeNameType[];
  }
>(
  draft: T,
  defaults?: TCertificateProfileDefaults | null
): T => {
  if (!draft.dismissedCommonNameSanTypes.length || draft.subjectAltNames.length) return draft;
  const remaining = withCommonNameSans({
    rows: [],
    subjectAttributes: draft.subjectAttributes,
    defaults,
    dismissedTypes: draft.dismissedCommonNameSanTypes
  });
  return remaining.length ? draft : { ...draft, dismissedCommonNameSanTypes: [] };
};

export const POLICY_FIELDS = [
  "subjectAttributes",
  "subjectAltNames",
  "ttl",
  "customExtensions"
] as const;

export type PolicyField = (typeof POLICY_FIELDS)[number];

const NO_DECLARATIONS: TCustomExtensionDeclaration[] = [];

type Revealed = { resetKey?: string; fields: ReadonlySet<PolicyField> };

export const usePolicyGuidance = ({
  policy,
  subjectAttributes,
  subjectAltNames,
  ttl,
  customExtensions,
  customExtensionDeclarations = NO_DECLARATIONS,
  isSubjectSectionShown,
  isSanSectionShown,
  isSubjectEvaluated = true,
  isValidityEvaluated = true,
  resetKey
}: {
  policy?: TCertificatePolicy | null;
  subjectAttributes: SubjectAttribute[];
  subjectAltNames: SubjectAltName[];
  ttl: string;
  customExtensions: { oid: string; value: string }[];
  customExtensionDeclarations?: TCustomExtensionDeclaration[];
  isSubjectSectionShown: boolean;
  isSanSectionShown: boolean;
  isSubjectEvaluated?: boolean;
  isValidityEvaluated?: boolean;
  resetKey?: string;
}) => {
  const [revealed, setRevealed] = useState<Revealed>({ resetKey, fields: new Set() });
  const fields = revealed.resetKey === resetKey ? revealed.fields : new Set<PolicyField>();

  const { subject, sans } = evaluateSubjectStep({
    rules: buildPolicyRules(isSubjectEvaluated ? policy : undefined),
    subjectAttributes,
    subjectAltNames,
    isSubjectSectionShown,
    isSanSectionShown
  });
  const extensions = evaluateCustomExtensions({
    declarations: customExtensionDeclarations,
    rows: customExtensions,
    rules: policy?.customExtensions
  });
  const maxTtl = policy?.validity?.max;
  const ttlHint = isValidityEvaluated ? getValidityHint(maxTtl) : undefined;
  const ttlError = isValidityEvaluated ? validateTtlAgainstPolicy(ttl, maxTtl) : undefined;

  const blocked = new Set<PolicyField>([
    ...(subject.isBlocking ? (["subjectAttributes"] as const) : []),
    ...(sans.isBlocking ? (["subjectAltNames"] as const) : []),
    ...(ttlError ? (["ttl"] as const) : []),
    ...(extensions.isBlocking ? (["customExtensions"] as const) : [])
  ]);

  const update = (change: (next: Set<PolicyField>) => void) =>
    setRevealed((previous) => {
      const next = new Set(previous.resetKey === resetKey ? previous.fields : []);
      change(next);
      return { resetKey, fields: next };
    });

  return {
    subject,
    sans,
    customExtensions: extensions,
    ttlHint,
    ttlError,
    isRevealed: (field: PolicyField) => fields.has(field),
    reveal: (names: readonly string[]) =>
      update((next) => {
        const wanted = new Set(names);
        POLICY_FIELDS.filter((field) => wanted.has(field)).forEach((field) => next.add(field));
      }),
    hide: (names: readonly PolicyField[]) =>
      update((next) => names.forEach((field) => next.delete(field))),
    findBlockedFields: (names: readonly string[]) =>
      POLICY_FIELDS.filter((field) => names.includes(field) && blocked.has(field))
  };
};

export type PolicyGuidance = ReturnType<typeof usePolicyGuidance>;
