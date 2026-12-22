import { useState } from "react";
import { subject } from "@casl/ability";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { Checkbox } from "@infisical/cipher/ui/checkbox";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field, FieldError, FieldSet } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Grid, Inline, InlineGrow, Stack } from "@infisical/cipher/ui/layout";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { Select, type SelectOption } from "@infisical/cipher/ui/select";
import { Separator } from "@infisical/cipher/ui/separator";
import { SmallText } from "@infisical/cipher/ui/text";
import { Textarea } from "@infisical/cipher/ui/textarea";
import { isAxiosError } from "axios";

import {
  ProjectPermissionCertificatePolicyActions,
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { validateCustomExtensionDefault } from "@app/helpers/certificateConstants";
import { caSupportsCapability } from "@app/hooks/api/ca/constants";
import { CaCapability, CaType } from "@app/hooks/api/ca/enums";
import type { TUnifiedCertificateAuthority } from "@app/hooks/api/ca/types";
import { policyMatchesSearch } from "@app/hooks/api/certificatePolicies/search";
import type { TCertificatePolicy } from "@app/hooks/api/certificatePolicies/types";
import { IssuerType, type TCertificateProfile } from "@app/hooks/api/certificateProfiles/types";
import {
  EXTENDED_KEY_USAGES_OPTIONS,
  FIPS_UNAVAILABLE_ALGORITHM_REASON,
  getCaKeyIncompatibilityReason,
  getCaSignatureIncompatibilityGroup,
  getRequiredKeyUsageIncompatibilityReason,
  getSignatureIncompatibilityReason,
  isAlgorithmUnavailableInFips,
  getSelfSignedIssuedKeyAlgorithm,
  isKeyUsageAllowedForKey,
  KEY_USAGES_OPTIONS
} from "@app/hooks/api/certificates/constants";
import { resourcePickerCopy } from "@app/hooks/api/pkiResourceAccess/gates";
import {
  itemAccess,
  type PickerListState,
  pickerOptions,
  resolvePickerList,
  selectionState
} from "@app/hooks/api/pkiResourceAccess/pickerList";
import { PkiResourceType } from "@app/hooks/api/pkiResourceAccess/types";
import { ApiErrorTypes } from "@app/hooks/api/types";

import { useDebounced } from "../../access/org/use-debounced";
import { useOrgId, useProjectPermission } from "../../access/permissions";
import { readableFailure, saved } from "../../access/toast";
import { availableFirst } from "../../components/available-first";
import { useV4Adapter } from "../../data/adapters";
import { orgHref } from "../../links";
import { useCaCreation } from "./ca-creation";
import {
  extensionLabel,
  extensionPlaceholder,
  isPresetExtension,
  oidOptions,
  presetCriticality,
  ruleKey,
  ruleTypeOption,
  SAN_LABELS,
  SAN_SHORT_LABELS,
  type SanType,
  SUBJECT_LABELS,
  SUBJECT_SHORT_LABELS,
  SUBJECT_PLACEHOLDERS,
  type SubjectType,
  usageLabel
} from "./policy-model";
import { CertificatePolicySheet, SanValueCombobox } from "./policy-sheet";
import {
  cloneIssuerOf,
  type DefaultEntry,
  defaultsToApi,
  type ExtensionDefault,
  normalizeSlug,
  type PolicyConstraints,
  policyConstraintsOf,
  PROFILE_SLUG_PATTERN,
  type ProfileDefaultsDraft,
  type ProfileDraft,
  profileDraftOf
} from "./profile-model";
import { stepAside } from "./step-aside";

const NO_DEFAULT = "__none__";
const uniqueById = <T extends { id: string }>(entries: T[]) => [
  ...new Map(entries.map((entry) => [entry.id, entry])).values()
];

const accessUnknownCopy = (label: string) =>
  `Could not check your access to this ${label}. Try refreshing.`;

const CA_PICKER_COPY = resourcePickerCopy(PkiResourceType.CertificateAuthority);
const POLICY_PICKER_COPY = resourcePickerCopy(PkiResourceType.CertificatePolicy);
const AWS_ACM_PUBLIC_TTL_DAYS = 198;

type ProfileErrors = Partial<
  Record<
    "slug" | "description" | "caId" | "policyId" | "template" | "ttlDays" | "signatureAlgorithm",
    string
  >
>;

const EntryList = <T extends string>({
  legend,
  emptyText,
  addLabel,
  entries,
  types,
  typeLabels,
  shortLabels,
  placeholder,
  addReason,
  onAdd,
  onChange,
  allowsCommonName,
  rowErrors
}: {
  legend: string;
  emptyText: string;
  addLabel: string;
  entries: DefaultEntry<T>[];
  types: (entry: DefaultEntry<T>) => T[];
  typeLabels: Record<T, string>;
  shortLabels: Record<T, string>;
  placeholder: (type: T) => string;
  addReason?: string;
  onAdd: () => void;
  onChange: (entries: DefaultEntry<T>[]) => void;
  allowsCommonName?: boolean;
  rowErrors?: Record<string, string>;
}) => {
  const setValue = (key: string, value: string) =>
    onChange(entries.map((item) => (item.key === key ? { ...item, value } : item)));
  return (
    <FieldSet
      legend={legend}
      actions={
        <Button variant="outline" size="sm" icon="plus" disabledReason={addReason} onClick={onAdd}>
          {addLabel}
        </Button>
      }
    >
      <Stack gap={8}>
        {entries.length === 0 && <SmallText muted>{emptyText}</SmallText>}
        {entries.map((entry) => (
          <Inline key={entry.key} gap={8} align="start" wrap={false}>
            <InlineGrow>
              <Inline gap={8} align="center">
                <Combobox
                  label={`${legend} type`}
                  width="xs"
                  options={[...new Set([entry.type, ...types(entry)])].map((type) =>
                    ruleTypeOption(type, shortLabels, typeLabels)
                  )}
                  value={entry.type}
                  onChange={(type) =>
                    onChange(
                      entries.map((item) =>
                        item.key === entry.key ? { ...item, type: type as T } : item
                      )
                    )
                  }
                />
                <InlineGrow>
                  <Field error={rowErrors?.[entry.key]}>
                    {allowsCommonName ? (
                      <SanValueCombobox
                        type={entry.type as SanType}
                        value={entry.value}
                        onChange={(value) => setValue(entry.key, value)}
                      />
                    ) : (
                      <Input
                        aria-label={`${typeLabels[entry.type]} value`}
                        placeholder={placeholder(entry.type)}
                        value={entry.value}
                        invalid={Boolean(rowErrors?.[entry.key])}
                        autoComplete="off"
                        onChange={(event) => setValue(entry.key, event.target.value)}
                      />
                    )}
                  </Field>
                </InlineGrow>
              </Inline>
            </InlineGrow>
            <Button
              variant="ghost"
              icon="trash"
              iconOnly
              onClick={() => onChange(entries.filter((item) => item.key !== entry.key))}
            >
              Remove entry
            </Button>
          </Inline>
        ))}
      </Stack>
    </FieldSet>
  );
};

const UsageChecks = ({
  legend,
  options,
  required,
  selected,
  blockedUsages = [],
  hint,
  onChange
}: {
  legend: string;
  options: { value: string; label: string }[];
  required: string[];
  selected: string[];
  blockedUsages?: string[];
  hint?: string;
  onChange: (next: string[]) => void;
}) => {
  const requiredSet = new Set(required);
  const selectedSet = new Set(selected);
  const blockedSet = new Set(blockedUsages);
  return (
    <FieldSet legend={legend}>
      <Stack gap={12}>
        <Grid columns={2} gap={12}>
          {options.map((option) => {
            const isRequired = requiredSet.has(option.value);
            const isBlocked = blockedSet.has(option.value);
            return (
              <Checkbox
                key={option.value}
                label={isRequired ? `${option.label} (required)` : option.label}
                checked={isRequired || (!isBlocked && selectedSet.has(option.value))}
                disabled={isRequired || isBlocked}
                onCheckedChange={(checked) => {
                  if (isRequired || isBlocked) return;
                  onChange(
                    checked === true
                      ? [...selected, option.value]
                      : selected.filter((usage) => usage !== option.value)
                  );
                }}
              />
            );
          })}
        </Grid>
        {blockedUsages.length > 0 && (
          <SmallText muted>
            Post-quantum and composite keys can only sign, so encryption and key agreement usages
            aren&apos;t available.
          </SmallText>
        )}
        {hint && <SmallText muted>{hint}</SmallText>}
      </Stack>
    </FieldSet>
  );
};

const ExtensionDefaults = ({
  allowed,
  extensions,
  onChange
}: {
  allowed: PolicyConstraints["customExtensions"];
  extensions: ExtensionDefault[];
  onChange: (next: ExtensionDefault[]) => void;
}) => {
  const selectable = allowed?.map((rule) => rule.oid) ?? null;
  const pinned = (oid: string) => allowed?.find((rule) => rule.oid === oid)?.critical;
  const declare = (oid: string, key: string = ruleKey()): ExtensionDefault => {
    const criticality = presetCriticality(oid) ?? pinned(oid);
    return { key, oid, critical: criticality === "critical", value: "" };
  };
  const taken = (except: string) =>
    new Set(extensions.filter((entry) => entry.key !== except).map((entry) => entry.oid));
  const allUsed = Boolean(
    selectable?.length && selectable.every((oid) => extensions.some((entry) => entry.oid === oid))
  );
  const update = (key: string, patch: Partial<ExtensionDefault>) =>
    onChange(extensions.map((entry) => (entry.key === key ? { ...entry, ...patch } : entry)));

  if (allowed && allowed.length === 0)
    return (
      <FieldSet legend="Custom extensions">
        <SmallText muted>The selected policy doesn&apos;t allow any custom extensions.</SmallText>
      </FieldSet>
    );
  return (
    <FieldSet
      legend="Custom extensions"
      actions={
        <Button
          variant="outline"
          size="sm"
          icon="plus"
          disabledReason={allUsed ? "Every extension this policy allows is declared" : undefined}
          onClick={() => {
            const used = new Set(extensions.map((entry) => entry.oid));
            onChange([...extensions, declare(selectable?.find((oid) => !used.has(oid)) ?? "")]);
          }}
        >
          Add extension
        </Button>
      }
    >
      <Stack gap={8}>
        {extensions.length === 0 && <SmallText muted>No custom extensions declared.</SmallText>}
        {extensions.map((entry) => {
          const preset = isPresetExtension(entry.oid);
          const locked = preset || Boolean(pinned(entry.oid));
          let lockReason: string | undefined;
          if (preset)
            lockReason =
              "Active Directory rejects certificates that mark this extension differently.";
          else if (locked)
            lockReason = "The certificate policy pins the criticality for this object identifier.";
          const valueError = validateCustomExtensionDefault(entry) ?? undefined;
          const others = taken(entry.key);
          return (
            <Stack key={entry.key} gap={4}>
              <Inline gap={12} align="start" wrap={false}>
                <InlineGrow>
                  <Inline gap={12} align="center">
                    {selectable ? (
                      <Combobox
                        label="Extension"
                        width="md"
                        placeholder="Select an extension"
                        options={selectable
                          .filter((oid) => !others.has(oid))
                          .map((oid) => ({
                            value: oid,
                            label: extensionLabel(
                              oid,
                              allowed?.find((rule) => rule.oid === oid)?.label
                            )
                          }))}
                        value={entry.oid}
                        onChange={(oid) =>
                          onChange(
                            extensions.map((item) =>
                              item.key === entry.key ? declare(oid, item.key) : item
                            )
                          )
                        }
                      />
                    ) : (
                      <Combobox
                        label="Extension"
                        placeholder="Select or enter an OID"
                        width="md"
                        mono
                        options={oidOptions([entry.oid]).filter(
                          (option) => !others.has(option.value)
                        )}
                        value={entry.oid}
                        onChange={(oid) =>
                          onChange(
                            extensions.map((item) =>
                              item.key === entry.key ? declare(oid, item.key) : item
                            )
                          )
                        }
                        onCreate={(oid) =>
                          onChange(
                            extensions.map((item) =>
                              item.key === entry.key ? declare(oid.trim(), item.key) : item
                            )
                          )
                        }
                        createLabel={(query) => `Use ${query}`}
                      />
                    )}
                    <InlineGrow>
                      <Input
                        aria-label="Extension value"
                        mono
                        placeholder={extensionPlaceholder(entry.oid)}
                        value={entry.value}
                        invalid={Boolean(valueError)}
                        autoComplete="off"
                        onChange={(event) => update(entry.key, { value: event.target.value })}
                      />
                    </InlineGrow>
                    <Checkbox
                      label="Critical"
                      checked={entry.critical}
                      disabled={locked}
                      title={lockReason}
                      onCheckedChange={(checked) =>
                        update(entry.key, { critical: checked === true })
                      }
                    />
                  </Inline>
                </InlineGrow>
                <Button
                  variant="ghost"
                  icon="trash"
                  iconOnly
                  onClick={() => onChange(extensions.filter((item) => item.key !== entry.key))}
                >
                  Remove custom extension
                </Button>
              </Inline>
              {valueError && <FieldError>{valueError}</FieldError>}
            </Stack>
          );
        })}
      </Stack>
    </FieldSet>
  );
};

const defaultOptionsOf = (
  constraints: PolicyConstraints | undefined,
  subjectAttributes: ProfileDefaultsDraft["subjectAttributes"]
) => {
  const usedSubjectTypes = new Set(subjectAttributes.map((entry) => entry.type));
  const allowedKeyUsages = new Set(constraints?.keyUsages);
  const allowedExtendedKeyUsages = new Set(constraints?.extendedKeyUsages);
  return {
    usedSubjectTypes,
    availableSubjectTypes: (constraints?.subjectTypes ?? []).filter(
      (type) => type === "domain_component" || !usedSubjectTypes.has(type)
    ),
    keyUsageOptions: KEY_USAGES_OPTIONS.filter(({ value }) => allowedKeyUsages.has(value)).map(
      ({ value }) => ({ value, label: usageLabel(value) })
    ),
    extendedKeyUsageOptions: EXTENDED_KEY_USAGES_OPTIONS.filter(({ value }) =>
      allowedExtendedKeyUsages.has(value)
    ).map(({ value }) => ({ value, label: usageLabel(value) }))
  };
};

const issuerTraitsOf = (draft: ProfileDraft, authorities: TUnifiedCertificateAuthority[]) => {
  const selectedCa =
    draft.issuerType === IssuerType.CA ? authorities.find((ca) => ca.id === draft.caId) : undefined;
  const isAzureAdcs = selectedCa?.type === CaType.AZURE_AD_CS;
  const isAdcs = selectedCa?.type === CaType.ADCS;
  return {
    isAzureAdcs,
    isAdcs,
    isExternalCa: Boolean(selectedCa && selectedCa.type !== CaType.INTERNAL),
    externalAdcs: isAzureAdcs || isAdcs,
    isAwsAcmPublic: selectedCa?.type === CaType.AWS_ACM_PUBLIC_CA,
    caKeyAlgorithm:
      selectedCa?.type === CaType.INTERNAL ? selectedCa.configuration.keyAlgorithm : undefined,
    supportsCustomExtensions:
      draft.issuerType === IssuerType.SELF_SIGNED ||
      (selectedCa !== undefined &&
        caSupportsCapability(selectedCa.type, CaCapability.CUSTOM_EXTENSIONS))
  };
};

const IssuerFields = ({
  draft,
  errors,
  set,
  orgId,
  authorities,
  caState,
  policyState,
  policySearch,
  live,
  canCreatePolicy,
  onCreatePolicy,
  caCreation
}: {
  draft: ProfileDraft;
  errors: ProfileErrors;
  set: (patch: Partial<ProfileDraft>, clear?: keyof ProfileErrors) => void;
  orgId: string;
  authorities: TUnifiedCertificateAuthority[];
  caState: PickerListState<TUnifiedCertificateAuthority>;
  policyState: PickerListState<TCertificatePolicy>;
  policySearch: {
    results: TCertificatePolicy[];
    isPending: boolean;
    failed: boolean;
    selectedLabel?: string;
    onSearch: (query: string) => void;
  };
  live: {
    caError?: string;
    caLoading: boolean;
    caNote?: string;
    policyError?: string;
    policyLoading: boolean;
    policyNote?: string;
    retryPolicy?: () => unknown;
  };
  canCreatePolicy: boolean;
  onCreatePolicy: () => void;
  caCreation: ReturnType<typeof useCaCreation>["creation"];
}) => {
  const caLoadError = caState.kind === "load-failed" ? CA_PICKER_COPY[caState.kind] : undefined;
  const policyLoadError =
    policyState.kind === "load-failed" || policySearch.failed
      ? POLICY_PICKER_COPY["load-failed"]
      : undefined;
  const adapter = useV4Adapter("pkiPolicies");
  const { isAzureAdcs, isAdcs, externalAdcs } = issuerTraitsOf(draft, authorities);
  const { data: azureTemplates } = adapter.useAzureAdcsTemplates({
    caId: draft.caId,
    isAzureAdcsCa: isAzureAdcs
  });
  const { data: adcsTemplates } = adapter.useAdcsTemplates({ caId: draft.caId, isAdcsCa: isAdcs });
  const templateOptions = isAzureAdcs
    ? (azureTemplates?.templates ?? []).map((template) => ({
        value: template.id,
        label: template.name
      }))
    : (adcsTemplates?.templates ?? []).map((template) => ({
        value: template.name,
        label: template.name
      }));
  const policyOptions = (policyState.kind === "ok" ? policySearch.results : []).map((entry) => ({
    value: entry.id,
    label: entry.name
  }));
  const caOptions = pickerOptions(caState).map((ca) => ({
    value: ca.id,
    label: ca.name,
    group: ca.type === CaType.INTERNAL ? "Internal CAs" : "External CAs"
  }));
  return (
    <Stack gap={16}>
      <Field
        label="Issuer type"
        description="Self-signed certificates have no CA chain, so use them only for testing or one-off identities."
        wide
      >
        <Select
          aria-label="Issuer type"
          options={[
            { value: IssuerType.CA, label: "Certificate authority" },
            { value: IssuerType.SELF_SIGNED, label: "Self-signed" }
          ]}
          value={draft.issuerType}
          onChange={(issuerType) =>
            set(
              issuerType === IssuerType.SELF_SIGNED
                ? { issuerType: IssuerType.SELF_SIGNED, caId: "", template: "" }
                : { issuerType: issuerType as IssuerType },
              "caId"
            )
          }
        />
      </Field>
      {draft.issuerType === IssuerType.CA && (
        <Field
          label="Certificate authority"
          error={caLoadError ?? live.caError ?? errors.caId}
          description={
            live.caNote ||
            (caState.kind === "none-exist" && (
              <>
                {CA_PICKER_COPY[caState.kind]}{" "}
                <a href={orgHref(orgId, "/cert-manager/certificate-authorities")}>
                  Create one in Certificate authorities
                </a>
              </>
            )) ||
            (caState.kind === "none-usable" && CA_PICKER_COPY[caState.kind]) ||
            undefined
          }
          wide
        >
          <Combobox
            label="Certificate authority"
            placeholder="Select a certificate authority"
            loading={caState.kind === "loading" || live.caLoading}
            emptyText={CA_PICKER_COPY[caState.kind]}
            invalid={Boolean(caLoadError ?? live.caError ?? errors.caId)}
            options={caOptions}
            value={draft.caId}
            onChange={(caId) =>
              set(caId === draft.caId ? { caId } : { caId, template: "" }, "caId")
            }
            creation={caCreation}
          />
        </Field>
      )}
      {externalAdcs && (
        <Field label="Windows ADCS template" error={errors.template} wide>
          <Combobox
            label="Windows ADCS template"
            placeholder={`Select an ${isAzureAdcs ? "Azure ADCS" : "ADCS"} certificate template`}
            invalid={Boolean(errors.template)}
            options={
              draft.template && !templateOptions.some((option) => option.value === draft.template)
                ? [...templateOptions, { value: draft.template, label: draft.template }]
                : templateOptions
            }
            value={draft.template}
            onChange={(template) => set({ template }, "template")}
          />
        </Field>
      )}
      <Field
        label="Certificate policy"
        description={
          live.policyNote ??
          (policyState.kind === "none-exist" || policyState.kind === "none-usable"
            ? POLICY_PICKER_COPY[policyState.kind]
            : "The rules every certificate from this profile must satisfy.")
        }
        error={policyLoadError ?? live.policyError ?? errors.policyId}
        wide
      >
        <Inline gap={8} align="center" wrap={false}>
          <InlineGrow>
            <Combobox
              label="Certificate policy"
              placeholder="Select a certificate policy"
              loading={
                policyState.kind === "loading" || policySearch.isPending || live.policyLoading
              }
              emptyText={POLICY_PICKER_COPY[policyState.kind]}
              invalid={Boolean(policyLoadError ?? live.policyError ?? errors.policyId)}
              options={policyOptions}
              onSearch={policySearch.onSearch}
              selectedLabel={policySearch.selectedLabel}
              value={draft.policyId}
              onChange={(policyId) =>
                set(
                  policyId === draft.policyId
                    ? { policyId }
                    : { policyId, defaults: profileDraftOf(undefined).defaults },
                  "policyId"
                )
              }
            />
          </InlineGrow>
          {live.retryPolicy && (
            <Button variant="outline" onClick={live.retryPolicy}>
              Try again
            </Button>
          )}
          <Button
            variant="outline"
            icon="plus"
            disabledReason={canCreatePolicy ? undefined : "Your role can't create policies"}
            onClick={() => onCreatePolicy()}
          >
            New policy
          </Button>
        </Inline>
      </Field>
    </Stack>
  );
};

const TtlDefault = ({
  externalAdcs,
  isAwsAcmPublic,
  ttlDays,
  error,
  onChange
}: {
  externalAdcs: boolean;
  isAwsAcmPublic: boolean;
  ttlDays: string;
  error?: string;
  onChange: (ttlDays: string) => void;
}) =>
  externalAdcs ? (
    <SmallText muted>
      The external CA&apos;s certificate template controls validity, key usages, extended key
      usages, and basic constraints.
    </SmallText>
  ) : (
    <Field
      label="Time to live in days"
      optional={!isAwsAcmPublic}
      description={
        isAwsAcmPublic
          ? "AWS ACM Public CA issues certificates with a fixed 198-day validity."
          : "Leave empty for no default."
      }
      error={error}
    >
      <Input
        type="number"
        min={1}
        width="xs"
        placeholder="365"
        disabled={isAwsAcmPublic}
        invalid={Boolean(error)}
        value={isAwsAcmPublic ? String(AWS_ACM_PUBLIC_TTL_DAYS) : ttlDays}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );

const AlgorithmDefaults = ({
  externalAdcs,
  isExternalCa,
  fipsEnabled,
  constraints,
  caKeyAlgorithm,
  isSelfSigned,
  signatureAlgorithm,
  keyAlgorithm,
  setDefaults
}: {
  externalAdcs: boolean;
  isExternalCa: boolean;
  fipsEnabled?: boolean;
  constraints?: PolicyConstraints;
  caKeyAlgorithm?: string | null;
  isSelfSigned: boolean;
  signatureAlgorithm: string;
  keyAlgorithm: string;
  setDefaults: (patch: Partial<ProfileDefaultsDraft>) => void;
}) => {
  const fipsReasonOf = (algorithm: string) =>
    isAlgorithmUnavailableInFips(algorithm, fipsEnabled)
      ? FIPS_UNAVAILABLE_ALGORITHM_REASON
      : undefined;
  return (
    <FieldSet legend="Algorithms">
      <Inline gap={12} align="start">
        {!externalAdcs && (
          <Field label="Signature algorithm">
            <Combobox
              label="Signature algorithm"
              width="md"
              options={availableFirst<SelectOption>([
                { value: NO_DEFAULT, label: "No default" },
                ...(constraints?.signatureAlgorithms ?? []).map((option) => {
                  const fipsReason = fipsReasonOf(option.value);
                  const reason =
                    fipsReason ??
                    getSignatureIncompatibilityReason(
                      option.value,
                      caKeyAlgorithm,
                      isSelfSigned ? keyAlgorithm : undefined
                    );
                  let group: string | undefined;
                  if (fipsReason) group = "Not available in FIPS mode";
                  else if (reason)
                    group = caKeyAlgorithm
                      ? getCaSignatureIncompatibilityGroup(caKeyAlgorithm)
                      : "Incompatible";
                  return {
                    ...option,
                    disabledReason: reason,
                    group
                  };
                })
              ])}
              value={signatureAlgorithm || NO_DEFAULT}
              onChange={(value) =>
                setDefaults({ signatureAlgorithm: value === NO_DEFAULT ? "" : value })
              }
            />
          </Field>
        )}
        <Field label="Key algorithm">
          <Combobox
            label="Key algorithm"
            width="md"
            options={availableFirst<SelectOption>([
              { value: NO_DEFAULT, label: "No default" },
              ...(constraints?.keyAlgorithms ?? []).map((option) => {
                const fipsReason = fipsReasonOf(option.value);
                const reason =
                  fipsReason ??
                  getRequiredKeyUsageIncompatibilityReason(
                    option.value,
                    constraints?.requiredKeyUsages
                  ) ??
                  getCaKeyIncompatibilityReason(option.value, caKeyAlgorithm, isExternalCa);
                let group: string | undefined;
                if (fipsReason) group = "Not available in FIPS mode";
                else if (reason) group = "Incompatible";
                return {
                  ...option,
                  disabledReason: reason,
                  group
                };
              })
            ])}
            value={keyAlgorithm || NO_DEFAULT}
            onChange={(value) => setDefaults({ keyAlgorithm: value === NO_DEFAULT ? "" : value })}
          />
        </Field>
      </Inline>
    </FieldSet>
  );
};

const BasicConstraintsDefaults = ({
  isCA,
  pathLength,
  setDefaults
}: {
  isCA: boolean;
  pathLength: string;
  setDefaults: (patch: Partial<ProfileDefaultsDraft>) => void;
}) => (
  <FieldSet legend="Basic constraints">
    <Stack gap={12}>
      <Checkbox
        label="Issue as certificate authority"
        description="Certificates default to the CA:TRUE extension."
        checked={isCA}
        onCheckedChange={(checked) =>
          setDefaults(checked === true ? { isCA: true } : { isCA: false, pathLength: "" })
        }
      />
      {isCA && (
        <Field
          label="Path length"
          optional
          description="How many sub-CA levels can exist below this certificate."
        >
          <Input
            type="number"
            min={0}
            width="xs"
            value={pathLength}
            onChange={(event) => setDefaults({ pathLength: event.target.value })}
          />
        </Field>
      )}
    </Stack>
  </FieldSet>
);

const DefaultsFields = ({
  draft,
  errors,
  sanErrors,
  setDefaults,
  clearTtlError,
  constraints,
  externalAdcs,
  isExternalCa,
  isAwsAcmPublic,
  fipsEnabled,
  caKeyAlgorithm,
  signatureAlgorithm,
  keyAlgorithm,
  supportsCustomExtensions
}: {
  draft: ProfileDraft;
  errors: ProfileErrors;
  sanErrors: Record<string, string>;
  setDefaults: (patch: Partial<ProfileDefaultsDraft>) => void;
  clearTtlError: () => void;
  constraints?: PolicyConstraints;
  externalAdcs: boolean;
  isExternalCa: boolean;
  isAwsAcmPublic: boolean;
  fipsEnabled?: boolean;
  caKeyAlgorithm?: string | null;
  signatureAlgorithm: string;
  keyAlgorithm: string;
  supportsCustomExtensions: boolean;
}) => {
  const { defaults } = draft;
  const { usedSubjectTypes, availableSubjectTypes, keyUsageOptions, extendedKeyUsageOptions } =
    defaultOptionsOf(constraints, defaults.subjectAttributes);
  const requiredKeyUsages = constraints?.requiredKeyUsages ?? [];
  const blockedKeyUsages = keyUsageOptions
    .map(({ value }) => value)
    .filter(
      (value) =>
        !isKeyUsageAllowedForKey(
          draft.issuerType === IssuerType.SELF_SIGNED
            ? getSelfSignedIssuedKeyAlgorithm(keyAlgorithm, signatureAlgorithm)
            : keyAlgorithm,
          value,
          requiredKeyUsages
        )
    );
  const selectedKeyUsages = new Set(defaults.keyUsages ?? []);
  const needsClassicalKeyHint =
    !keyAlgorithm &&
    keyUsageOptions.some(
      ({ value }) =>
        !isKeyUsageAllowedForKey(caKeyAlgorithm, value) &&
        (selectedKeyUsages.has(value) || requiredKeyUsages.includes(value))
    );
  let subjectAddReason: string | undefined;
  let sanAddReason: string | undefined;
  if (!constraints) {
    subjectAddReason = "Wait for the policy to load";
    sanAddReason = subjectAddReason;
  } else {
    if (!availableSubjectTypes.length)
      subjectAddReason = constraints.subjectTypes.length
        ? "Every allowed attribute is already added"
        : "The policy allows no subject attributes";
    if (!constraints.sanTypes.length) sanAddReason = "The policy allows no SANs";
  }
  return !draft.policyId ? (
    <EmptyState
      size="sm"
      icon="shield-check"
      title="Select a certificate policy on the Issuer step to configure defaults"
    />
  ) : (
    <Stack gap={24}>
      <TtlDefault
        externalAdcs={externalAdcs}
        isAwsAcmPublic={isAwsAcmPublic}
        ttlDays={defaults.ttlDays}
        error={errors.ttlDays}
        onChange={(ttlDays) => {
          setDefaults({ ttlDays });
          clearTtlError();
        }}
      />
      <Separator />
      <EntryList<SubjectType>
        legend="Subject attributes"
        emptyText="No subject attribute defaults."
        addLabel="Add attribute"
        entries={defaults.subjectAttributes}
        types={(entry) =>
          (constraints?.subjectTypes ?? []).filter(
            (type) =>
              type === entry.type || type === "domain_component" || !usedSubjectTypes.has(type)
          )
        }
        typeLabels={SUBJECT_LABELS}
        shortLabels={SUBJECT_SHORT_LABELS}
        placeholder={(type) =>
          type === "common_name" && constraints?.allowsWildcards === false
            ? "e.g. example.com"
            : SUBJECT_PLACEHOLDERS[type]
        }
        addReason={subjectAddReason}
        onAdd={() =>
          setDefaults({
            subjectAttributes: [
              ...defaults.subjectAttributes,
              { key: ruleKey(), type: availableSubjectTypes[0], value: "" }
            ]
          })
        }
        onChange={(subjectAttributes) => setDefaults({ subjectAttributes })}
      />
      <EntryList<SanType>
        legend="Subject alternative names"
        emptyText="No SAN defaults."
        addLabel="Add SAN"
        entries={defaults.sans}
        types={() => constraints?.sanTypes ?? []}
        typeLabels={SAN_LABELS}
        shortLabels={SAN_SHORT_LABELS}
        placeholder={() =>
          constraints?.allowsWildcards === false ? "example.com" : "example.com or *.example.com"
        }
        addReason={sanAddReason}
        onAdd={() =>
          setDefaults({
            sans: [
              ...defaults.sans,
              { key: ruleKey(), type: constraints?.sanTypes[0] ?? "dns_name", value: "" }
            ]
          })
        }
        onChange={(sans) => setDefaults({ sans })}
        allowsCommonName
        rowErrors={sanErrors}
      />
      <Separator />
      <AlgorithmDefaults
        externalAdcs={externalAdcs}
        isExternalCa={isExternalCa}
        fipsEnabled={fipsEnabled}
        constraints={constraints}
        caKeyAlgorithm={caKeyAlgorithm}
        isSelfSigned={draft.issuerType === IssuerType.SELF_SIGNED}
        signatureAlgorithm={signatureAlgorithm}
        keyAlgorithm={keyAlgorithm}
        setDefaults={setDefaults}
      />
      {!externalAdcs && keyUsageOptions.length > 0 && (
        <UsageChecks
          legend="Key usages"
          options={keyUsageOptions}
          required={requiredKeyUsages}
          selected={defaults.keyUsages ?? []}
          blockedUsages={blockedKeyUsages}
          hint={
            needsClassicalKeyHint
              ? "Post-quantum and composite keys can only sign, so requests that use these default key usages need an RSA key for Key or Data Encipherment, or an ECDSA key for Key Agreement, Encipher Only or Decipher Only."
              : undefined
          }
          onChange={(keyUsages) => setDefaults({ keyUsages })}
        />
      )}
      {!externalAdcs && extendedKeyUsageOptions.length > 0 && (
        <UsageChecks
          legend="Extended key usages"
          options={extendedKeyUsageOptions}
          required={constraints?.requiredExtendedKeyUsages ?? []}
          selected={defaults.extendedKeyUsages ?? []}
          onChange={(extendedKeyUsages) => setDefaults({ extendedKeyUsages })}
        />
      )}
      {!externalAdcs && constraints?.allowsCA && (
        <BasicConstraintsDefaults
          isCA={defaults.isCA}
          pathLength={defaults.pathLength}
          setDefaults={setDefaults}
        />
      )}
      {supportsCustomExtensions && (
        <ExtensionDefaults
          allowed={constraints?.customExtensions ?? null}
          extensions={defaults.customExtensions}
          onChange={(customExtensions) => setDefaults({ customExtensions })}
        />
      )}
    </Stack>
  );
};

export const CertificateProfileSheet = ({
  projectId,
  profile,
  mode = "create",
  initialSlug,
  requireAttach,
  onCreated,
  onClose
}: {
  projectId: string;
  profile?: TCertificateProfile;
  mode?: "create" | "edit" | "clone";
  initialSlug?: string;
  requireAttach?: boolean;
  // The sheet stays open until this settles.
  onCreated?: (profile: TCertificateProfile) => void | Promise<void>;
  onClose: () => void;
}) => {
  const orgId = useOrgId();
  const adapter = useV4Adapter("pkiPolicies");
  const { data: serverConfig } = useV4Adapter("admin").useServerConfig();
  const fipsEnabled = serverConfig?.fipsEnabled;
  const create = adapter.useCreateProfile();
  const update = adapter.useUpdateProfile();
  const { permission } = useProjectPermission(projectId);
  const allCasQuery = useV4Adapter("certificates").useCertificateAuthorities();
  const editableCasQuery = useV4Adapter("certificateAuthorities").useEditableCas();
  const allAuthorities = allCasQuery.data ?? [];
  const listedAuthorities = editableCasQuery.data ?? [];
  const [createdAuthorities, setCreatedAuthorities] = useState<TUnifiedCertificateAuthority[]>([]);
  const isEdit = mode === "edit" && Boolean(profile);
  const currentCa =
    isEdit && profile?.caId ? allAuthorities.find((ca) => ca.id === profile.caId) : undefined;
  const authorities = [
    ...listedAuthorities,
    ...(currentCa && !listedAuthorities.some((listed) => listed.id === currentCa.id)
      ? [currentCa]
      : []),
    ...createdAuthorities.filter((ca) => !listedAuthorities.some((listed) => listed.id === ca.id))
  ];
  const allPoliciesQuery = adapter.usePolicies({
    limit: 100,
    offset: 0
  });
  const editablePoliciesQuery = adapter.usePolicies({
    limit: 100,
    offset: 0,
    editableOnly: true
  });
  const [policyQuery, setPolicyQuery] = useState("");
  const policySearchText = useDebounced(policyQuery.trim());
  const searchedPoliciesQuery = adapter.usePolicies({
    limit: 100,
    offset: 0,
    editableOnly: true,
    search: policySearchText || undefined
  });
  const caRolesQuery = adapter.useMyResourceRoles(PkiResourceType.CertificateAuthority);
  const policyRolesQuery = adapter.useMyResourceRoles(PkiResourceType.CertificatePolicy);
  const allPolicyList = allPoliciesQuery.data;
  const [createdPolicies, setCreatedPolicies] = useState<TCertificatePolicy[]>([]);
  const editablePolicies = editablePoliciesQuery.data?.certificatePolicies ?? [];
  const searchedPolicies = searchedPoliciesQuery.data?.certificatePolicies ?? [];
  const currentPolicyId = isEdit ? (profile?.certificatePolicyId ?? "") : "";
  const currentPolicyQuery = adapter.usePolicy({ policyId: currentPolicyId });
  const [initial, setInitial] = useState(() =>
    profileDraftOf(profile, { clone: mode === "clone", initialSlug })
  );
  const [draft, setDraft] = useState(initial);
  const selectedPolicyQuery = adapter.usePolicy({ policyId: draft.policyId });
  const policy = selectedPolicyQuery.data;
  const selectedPolicy = policy && policy.id === draft.policyId ? policy : undefined;
  const offeredPolicies = [
    ...editablePolicies,
    ...searchedPolicies,
    ...createdPolicies,
    ...(currentPolicyId ? [{ id: currentPolicyId }] : [])
  ];
  const offeredCas = [...authorities, ...(isEdit && profile?.caId ? [{ id: profile.caId }] : [])];
  const caAccess =
    draft.issuerType === IssuerType.CA && draft.caId
      ? itemAccess(draft.caId, caRolesQuery, offeredCas)
      : "usable";
  const policyAccess = draft.policyId
    ? itemAccess(draft.policyId, policyRolesQuery, offeredPolicies)
    : "usable";
  const policyList = {
    certificatePolicies: uniqueById([
      ...editablePolicies,
      ...(currentPolicyQuery.data ? [currentPolicyQuery.data] : []),
      ...createdPolicies,
      ...(selectedPolicy && policyAccess === "usable" ? [selectedPolicy] : [])
    ])
  };
  const policyChoices = policySearchText
    ? uniqueById([
        ...searchedPolicies,
        ...policyList.certificatePolicies.filter((entry) =>
          policyMatchesSearch(entry, policySearchText)
        )
      ])
    : policyList.certificatePolicies;
  const caState = resolvePickerList(
    isEdit ? [allCasQuery, editableCasQuery] : [editableCasQuery],
    () => ({ all: [...allAuthorities, ...createdAuthorities], usable: authorities }),
    { explainEmpty: [allCasQuery] }
  );
  const policyState = resolvePickerList(
    isEdit ? [currentPolicyQuery, editablePoliciesQuery] : [editablePoliciesQuery],
    () => ({
      all: [...(allPolicyList?.certificatePolicies ?? []), ...createdPolicies],
      usable: policyList.certificatePolicies
    }),
    { explainEmpty: [allPoliciesQuery] }
  );
  const [isCloneIssuerChecked, setIsCloneIssuerChecked] = useState(mode !== "clone");
  if (!isCloneIssuerChecked) {
    const accessInputs = {
      ca: { offered: offeredCas, roles: caRolesQuery },
      policy: { offered: offeredPolicies, roles: policyRolesQuery }
    };
    const checked = cloneIssuerOf(draft, accessInputs);
    if (checked) {
      setIsCloneIssuerChecked(true);
      setInitial((current) => cloneIssuerOf(current, accessInputs) ?? current);
      setDraft(checked);
    }
  }
  const caSelection =
    draft.issuerType === IssuerType.CA
      ? selectionState(draft.caId, authorities, editableCasQuery)
      : "ready";
  const policySelection = selectionState(
    draft.policyId,
    policyList.certificatePolicies,
    selectedPolicyQuery
  );
  const live = {
    caError:
      (caAccess === "unknown" && accessUnknownCopy("certificate authority")) ||
      (caSelection === "failed" && CA_PICKER_COPY["load-failed"]) ||
      undefined,
    caLoading: caAccess === "pending" || caSelection === "loading",
    caNote:
      caAccess === "pending" ? "Checking your access to this certificate authority." : undefined,
    policyError:
      (policyAccess === "unknown" && accessUnknownCopy("certificate policy")) ||
      (policySelection === "failed" && "Could not load the selected certificate policy.") ||
      undefined,
    policyLoading: policyAccess === "pending" || policySelection === "loading",
    policyNote:
      policyAccess === "pending" ? "Checking your access to this certificate policy." : undefined,
    retryPolicy: policySelection === "failed" ? () => selectedPolicyQuery.refetch() : undefined
  };
  const [errors, setErrors] = useState<ProfileErrors>({});
  const [sanErrors, setSanErrors] = useState<Record<string, string>>({});
  const [creatingPolicy, setCreatingPolicy] = useState(false);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: dirty,
    onDiscard: onClose
  });
  const constraints =
    policy && policy.id === draft.policyId ? policyConstraintsOf(policy) : undefined;
  const {
    isAzureAdcs,
    isExternalCa,
    externalAdcs,
    isAwsAcmPublic,
    caKeyAlgorithm,
    supportsCustomExtensions
  } = issuerTraitsOf(draft, authorities);
  const keyAlgorithm =
    draft.defaults.keyAlgorithm &&
    !isAlgorithmUnavailableInFips(draft.defaults.keyAlgorithm, fipsEnabled) &&
    !getRequiredKeyUsageIncompatibilityReason(
      draft.defaults.keyAlgorithm,
      constraints?.requiredKeyUsages
    ) &&
    !getCaKeyIncompatibilityReason(draft.defaults.keyAlgorithm, caKeyAlgorithm, isExternalCa)
      ? draft.defaults.keyAlgorithm
      : "";
  const signatureAlgorithm =
    draft.defaults.signatureAlgorithm &&
    !isAlgorithmUnavailableInFips(draft.defaults.signatureAlgorithm, fipsEnabled) &&
    !getSignatureIncompatibilityReason(
      draft.defaults.signatureAlgorithm,
      caKeyAlgorithm,
      draft.issuerType === IssuerType.SELF_SIGNED ? keyAlgorithm : undefined
    )
      ? draft.defaults.signatureAlgorithm
      : "";
  const canCreatePolicy = permission.can(
    ProjectPermissionCertificatePolicyActions.Create,
    ProjectPermissionSub.CertificatePolicies
  );

  const set = (patch: Partial<ProfileDraft>, clear?: keyof ProfileErrors) => {
    setDraft((current) => ({ ...current, ...patch }));
    if (clear) setErrors((current) => ({ ...current, [clear]: undefined }));
  };
  const caCreation = useCaCreation(projectId, (ca) => {
    setCreatedAuthorities((current) => [...current, ca]);
    set({ caId: ca.id, template: "" }, "caId");
  });
  const setDefaults = (patch: Partial<ProfileDefaultsDraft>) => {
    setDraft((current) => ({ ...current, defaults: { ...current.defaults, ...patch } }));
    if (patch.sans) setSanErrors({});
  };
  const report = (next: ProfileErrors) => {
    setErrors(next);
    return !Object.values(next).some(Boolean);
  };
  const validateDetails = () => {
    const slug = draft.slug.trim();
    let slugError: string | undefined;
    if (!slug) slugError = "Enter a name.";
    else if (slug.length > 255) slugError = "Use 255 characters or fewer.";
    else if (!PROFILE_SLUG_PATTERN.test(slug))
      slugError = "Use only lowercase letters, numbers, and hyphens.";
    else if (
      !isEdit &&
      !permission.can(
        ProjectPermissionCertificateProfileActions.Create,
        subject(ProjectPermissionSub.CertificateProfiles, { slug })
      )
    )
      slugError = "Your role can't create a profile with this name. Choose an allowed name.";
    else if (
      requireAttach &&
      !permission.can(
        ProjectPermissionCertificateProfileActions.ManageApplicationAttachments,
        subject(ProjectPermissionSub.CertificateProfiles, { slug })
      )
    )
      slugError = "Your role can't attach a profile with this name. Choose an allowed name.";
    return report({
      slug: slugError,
      description:
        draft.description.trim().length > 255 ? "Use 255 characters or fewer." : undefined
    });
  };
  const validateIssuer = () =>
    report({
      caId:
        draft.issuerType === IssuerType.CA && (!draft.caId || caAccess === "unusable")
          ? "Select a certificate authority."
          : undefined,
      template:
        externalAdcs && !draft.template.trim()
          ? `Select the ${isAzureAdcs ? "Azure ADCS" : "ADCS"} certificate template.`
          : undefined,
      policyId:
        !draft.policyId || policyAccess === "unusable" ? "Select a certificate policy." : undefined
    }) &&
    !live.caError &&
    !live.caLoading &&
    !live.policyError &&
    !live.policyLoading;
  const validateDefaults = () => {
    const ttl = draft.defaults.ttlDays.trim();
    const emptySans = Object.fromEntries(
      draft.defaults.sans
        .filter((san) => !san.value.trim())
        .map((san) => [san.key, "Enter a value, or remove this SAN."])
    );
    setSanErrors(emptySans);
    const isValid = report({
      ttlDays:
        ttl && !isAwsAcmPublic && !(Number.parseInt(ttl, 10) >= 1)
          ? "Enter at least 1 day, or leave it empty."
          : undefined
    });
    const hasInvalidExtension =
      supportsCustomExtensions &&
      draft.defaults.customExtensions.some((entry) => validateCustomExtensionDefault(entry));
    return isValid && !Object.keys(emptySans).length && !hasInvalidExtension;
  };

  const save = async () => {
    const defaults = defaultsToApi(draft.defaults, {
      constraints,
      externalAdcs,
      customExtensions: supportsCustomExtensions,
      fixedTtlDays: isAwsAcmPublic ? AWS_ACM_PUBLIC_TTL_DAYS : undefined,
      signatureAlgorithm,
      keyAlgorithm,
      isSelfSigned: draft.issuerType === IssuerType.SELF_SIGNED
    });
    const externalConfigs = externalAdcs ? { template: draft.template.trim() } : undefined;
    const slug = draft.slug.trim();
    try {
      if (isEdit && profile) {
        await update.mutateAsync({
          profileId: profile.id,
          slug,
          description: draft.description.trim(),
          issuerType: draft.issuerType,
          ...(externalConfigs && { externalConfigs }),
          defaults
        });
        saved(`Certificate profile ${slug} updated`);
      } else {
        const created = await create.mutateAsync({
          slug,
          description: draft.description.trim(),
          issuerType: draft.issuerType,
          caId: draft.issuerType === IssuerType.SELF_SIGNED ? undefined : draft.caId || undefined,
          certificatePolicyId: draft.policyId,
          ...(externalConfigs && { externalConfigs }),
          ...(defaults && { defaults })
        });
        saved(`Certificate profile ${slug} created`);
        await onCreated?.(created);
      }
    } catch (error) {
      if (isAxiosError(error) && error.response?.data?.error === ApiErrorTypes.ConflictError) {
        return { fields: { slug: error.response.data?.message ?? "This name is already in use." } };
      }
      readableFailure(`Couldn't ${isEdit ? "update" : "create"} the certificate profile.`)(error);
    }
    onClose();
    return true;
  };

  const detailsStep = {
    title: "Details",
    summary: draft.slug || undefined,
    aside: stepAside("Certificate requests reference the profile by this name."),
    validate: validateDetails,
    content: (
      <Stack gap={16}>
        <Field
          label="Name"
          name="slug"
          description="Lowercase letters, numbers, and hyphens. Spaces become hyphens."
          error={errors.slug}
          wide
        >
          <Input
            value={draft.slug}
            invalid={Boolean(errors.slug)}
            placeholder="tls-server"
            autoComplete="off"
            onChange={(event) => set({ slug: normalizeSlug(event.target.value) }, "slug")}
          />
        </Field>
        <Field label="Description" optional error={errors.description} wide>
          <Textarea
            rows={3}
            value={draft.description}
            placeholder="What this profile issues"
            onChange={(event) => set({ description: event.target.value }, "description")}
          />
        </Field>
      </Stack>
    )
  };

  const issuerStep = {
    title: "Issuer",
    validate: validateIssuer,
    content: (
      <IssuerFields
        draft={draft}
        errors={errors}
        set={set}
        orgId={orgId}
        authorities={authorities}
        caState={caState}
        policyState={policyState}
        policySearch={{
          results: policyChoices,
          isPending: Boolean(policySearchText) && searchedPoliciesQuery.isPending,
          failed: Boolean(policySearchText && searchedPoliciesQuery.error),
          selectedLabel: selectedPolicy?.name,
          onSearch: setPolicyQuery
        }}
        live={live}
        canCreatePolicy={canCreatePolicy}
        onCreatePolicy={() => setCreatingPolicy(true)}
        caCreation={caCreation.creation}
      />
    )
  };

  const defaultsStep = {
    title: "Certificate defaults",
    aside: stepAside(
      "Applied when a request leaves a value out. A request can override any of them within the policy's limits."
    ),
    validate: validateDefaults,
    content: (
      <DefaultsFields
        draft={draft}
        errors={errors}
        sanErrors={sanErrors}
        setDefaults={setDefaults}
        clearTtlError={() => setErrors((current) => ({ ...current, ttlDays: undefined }))}
        constraints={constraints}
        externalAdcs={externalAdcs}
        isExternalCa={isExternalCa}
        isAwsAcmPublic={isAwsAcmPublic}
        fipsEnabled={fipsEnabled}
        caKeyAlgorithm={caKeyAlgorithm}
        signatureAlgorithm={signatureAlgorithm}
        keyAlgorithm={keyAlgorithm}
        supportsCustomExtensions={supportsCustomExtensions}
      />
    )
  };

  const titles = {
    create: "Create certificate profile",
    edit: "Edit certificate profile",
    clone: "Clone certificate profile"
  };
  return (
    <>
      <MultiStep
        variant="sheet"
        completeVariant="accent"
        layout="aside"
        title={titles[isEdit ? "edit" : mode]}
        open
        onOpenChange={(next) => {
          if (!next) requestDiscard();
        }}
        completeLabel={isEdit ? "Save changes" : "Create profile"}
        onComplete={save}
        steps={isEdit ? [detailsStep, defaultsStep] : [detailsStep, issuerStep, defaultsStep]}
      />
      {creatingPolicy && (
        <CertificatePolicySheet
          projectId={projectId}
          defaultName={draft.slug ? `${draft.slug}-policy` : undefined}
          onCreated={(created) => {
            setCreatedPolicies((current) => [...current, created]);
            set({ policyId: created.id, defaults: profileDraftOf(undefined).defaults }, "policyId");
          }}
          onClose={() => setCreatingPolicy(false)}
        />
      )}
      {caCreation.sheets}
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        description="Your unsaved profile changes will be lost."
      />
    </>
  );
};
