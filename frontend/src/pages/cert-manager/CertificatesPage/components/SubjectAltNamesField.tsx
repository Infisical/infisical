import { Control, Controller } from "react-hook-form";
import { Plus, Trash2 } from "lucide-react";

import {
  CertificateIssuanceLimitsUpgradeIntent,
  useUpgradeGate
} from "@app/components/license/UpgradeGate";
import {
  Button,
  Field,
  FieldError,
  FieldLabel,
  IconButton,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@app/components/v3";
import { useSubscription } from "@app/context";
import { CertSubjectAlternativeNameType } from "@app/helpers/certificateConstants";
import { PolicyNotice, PolicyRowGuidance } from "@app/helpers/certificatePolicyGuidance";
import { getSanPlaceholder, getSanTypeLabels, SubjectAltName } from "@app/helpers/certificateUtils";

import { PolicyNoticeList } from "./PolicyNoticeList";
import { PolicyRowMessage } from "./PolicyRowMessage";

type SubjectAltNamesFieldProps = {
  control: Control<any>;
  allowedSanTypes: CertSubjectAlternativeNameType[];
  error?: string;
  rowErrors?: (string | undefined)[];
  /** Per-row policy findings: the constraint, how the value breaks it, and whether it is fixed. */
  policyRows?: PolicyRowGuidance[];
  /** Violations spanning several rows, such as an unmet required SAN pattern. */
  policyNotices?: PolicyNotice[];
  /** Policy findings stay hidden until the requester tries to leave the step. */
  revealPolicyErrors?: boolean;
  shouldUnregister?: boolean;
  namePrefix?: string;
  onDismissCommonNameSan?: (type: CertSubjectAlternativeNameType) => void;
  /** False when the profile's policy refuses wildcard common names and DNS SANs. */
  allowsWildcards?: boolean;
};

export const SubjectAltNamesField = ({
  control,
  allowedSanTypes,
  error,
  rowErrors,
  policyRows,
  policyNotices,
  revealPolicyErrors,
  shouldUnregister,
  namePrefix = "subjectAltNames",
  onDismissCommonNameSan,
  allowsWildcards = true
}: SubjectAltNamesFieldProps) => {
  const sanTypeLabels = getSanTypeLabels();
  const { subscription } = useSubscription();
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const { maxSansPerCertificate, maxWildcardCertificates } = subscription;
  // 0 means the plan has no wildcard support at all, which the backend refuses before it counts
  // anything, so it is the one cap this form can mirror exactly.
  const areWildcardsUnavailable = maxWildcardCertificates === 0;

  return (
    <>
      <Controller
        control={control}
        name={namePrefix}
        shouldUnregister={shouldUnregister}
        render={({ field: { onChange, value } }) => {
          const currentValues: SubjectAltName[] = value || [];
          const isAtSanLimit =
            typeof maxSansPerCertificate === "number" &&
            currentValues.length >= maxSansPerCertificate;
          return (
            <Field className="mb-4">
              <FieldLabel>Subject Alternative Names (SANs)</FieldLabel>
              <div className="space-y-3">
                {currentValues.map((san, index) => {
                  const policy = policyRows?.[index];
                  const isBlockedWildcard = areWildcardsUnavailable && san.value?.includes("*");
                  const rowError =
                    rowErrors?.[index] ??
                    (isBlockedWildcard
                      ? "Wildcard certificates are not available on your plan."
                      : undefined) ??
                    (revealPolicyErrors ? policy?.error : undefined);

                  return (
                    // eslint-disable-next-line react/no-array-index-key
                    <div key={`subject-alt-name-${index}`} className="flex items-start gap-2">
                      <Select
                        value={san.type}
                        onValueChange={(newType) => {
                          const newValue = [...currentValues];
                          newValue[index] = {
                            ...san,
                            type: newType as CertSubjectAlternativeNameType
                          };
                          onChange(newValue);
                        }}
                      >
                        <SelectTrigger
                          className="w-32"
                          disabled={policy?.isLocked || san.isFromCommonName}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent position="popper">
                          {allowedSanTypes.map((sanType) => (
                            <SelectItem key={sanType} value={sanType}>
                              {sanTypeLabels[sanType]}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <div className="min-w-0 flex-1">
                        <Input
                          value={san.value}
                          onChange={(e) => {
                            const nextSanValue = e.target.value;
                            if (
                              areWildcardsUnavailable &&
                              nextSanValue.includes("*") &&
                              !san.value?.includes("*")
                            ) {
                              openUpgradeGate({
                                intent: CertificateIssuanceLimitsUpgradeIntent,
                                paywallKey: "cert-manager.certificate-wildcards"
                              });
                              return;
                            }
                            const newValue = [...currentValues];
                            newValue[index] = { ...san, value: nextSanValue };
                            onChange(newValue);
                          }}
                          placeholder={getSanPlaceholder(
                            san.type,
                            allowsWildcards && !areWildcardsUnavailable
                          )}
                          isError={Boolean(rowError)}
                          readOnly={san.isFromCommonName}
                          className="w-full"
                        />
                        {rowError && <PolicyRowMessage isError lines={[rowError]} />}
                        {!rowError && san.isFromCommonName && (
                          <PolicyRowMessage lines={["Same as common name, added by the profile"]} />
                        )}
                        {!rowError && !san.isFromCommonName && policy?.hint && (
                          <PolicyRowMessage lines={policy.hint} />
                        )}
                      </div>
                      {policy?.isLocked ||
                      (san.isFromCommonName &&
                        currentValues.filter((row) => row.value.trim()).length === 1) ? (
                        <span className="w-9 shrink-0" />
                      ) : (
                        <IconButton
                          type="button"
                          variant="ghost"
                          aria-label="Remove entry"
                          onClick={() => {
                            if (san.isFromCommonName) {
                              onDismissCommonNameSan?.(san.type);
                              return;
                            }
                            onChange(currentValues.filter((_, i) => i !== index));
                          }}
                        >
                          <Trash2 />
                        </IconButton>
                      )}
                    </div>
                  );
                })}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const defaultType =
                      allowedSanTypes.length > 0
                        ? allowedSanTypes[0]
                        : CertSubjectAlternativeNameType.DNS_NAME;
                    const droppable = currentValues.filter(
                      (row, index) => row.isFromCommonName && !policyRows?.[index]?.isLocked
                    );
                    if (
                      isAtSanLimit &&
                      currentValues.length - droppable.length >= (maxSansPerCertificate ?? 0)
                    ) {
                      openUpgradeGate({
                        intent: CertificateIssuanceLimitsUpgradeIntent,
                        paywallKey: "cert-manager.certificate-san-limit"
                      });
                      return;
                    }
                    const dropped = new Set(isAtSanLimit ? droppable : []);
                    dropped.forEach((row) => onDismissCommonNameSan?.(row.type));
                    onChange([
                      ...currentValues.filter((row) => !dropped.has(row)),
                      { type: defaultType, value: "" }
                    ]);
                  }}
                >
                  <Plus className="size-4" /> Add SAN
                </Button>
              </div>
              {isAtSanLimit && (
                <PolicyRowMessage
                  lines={[
                    `Your plan allows up to ${maxSansPerCertificate} subject alternative names per certificate.`
                  ]}
                />
              )}
              {error && <FieldError>{error}</FieldError>}
              {revealPolicyErrors && <PolicyNoticeList notices={policyNotices ?? []} />}
            </Field>
          );
        }}
      />
      {upgradeGate}
    </>
  );
};
