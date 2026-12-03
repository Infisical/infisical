import { useMemo, useState } from "react";
import { Controller, useFormContext } from "react-hook-form";
import axios from "axios";

import { TtlFormLabel } from "@app/components/features";
import {
  Checkbox,
  Combobox,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@app/components/v3";
import {
  ApprovalPolicyType,
  CertRequestPolicyOperation,
  isCertificateActionPolicyType
} from "@app/hooks/api/approvalPolicies";
import { useListCertificateProfiles } from "@app/hooks/api/certificateProfiles";
import {
  PkiApplicationResourceActions,
  PkiApplicationResourceSub,
  useAttachPkiApplicationProfiles,
  useGetPkiApplicationPermissions,
  useListPkiApplicationProfiles
} from "@app/hooks/api/pkiApplications";
import { useProfileCreation } from "@app/pages/cert-manager/PoliciesPage/components/CertificateProfilesTab/useProfileCreation";

import { getCertPolicyTypeLabel } from "../policyConstraints";
import { TPolicyForm } from "../PolicySchema";

type ProfileOption = {
  label: string;
  value: string;
};

type Props = {
  applicationId?: string;
  isEditing?: boolean;
};

const REVOCATION_PICKER_VALUE = "revocation";
const DELETION_PICKER_VALUE = "deletion";

const PROFILES_DESCRIPTION: Partial<Record<ApprovalPolicyType, string>> = {
  [ApprovalPolicyType.CertRevocation]:
    "Revoking a certificate issued from these selected profiles requires approval",
  [ApprovalPolicyType.CertDeletion]:
    "Deleting a certificate issued from these selected profiles requires approval"
};

const POLICY_TYPE_DESCRIPTION: Record<string, string> = {
  [CertRequestPolicyOperation.Issuance]:
    "Issuance covers new certificates, and renewals that change the certificate, come with a new CSR, or renew an imported or discovered certificate",
  [CertRequestPolicyOperation.Renewal]:
    "Renewal covers every renewal, including automatic renewals",
  [REVOCATION_PICKER_VALUE]: "Revocation covers revoking certificates",
  [DELETION_PICKER_VALUE]: "Deletion covers deleting certificates"
};

const BYPASS_ACTION = {
  [CertRequestPolicyOperation.Issuance]: "issue or renew",
  [CertRequestPolicyOperation.Renewal]: "renew"
};

export const PolicyDetailsStep = ({ applicationId, isEditing }: Props) => {
  const { control, getValues, setValue, watch } = useFormContext<TPolicyForm>();
  const policyType = watch("policyType");
  const isCertificateActionPolicy = isCertificateActionPolicyType(policyType);
  const operation = watch("operation");

  const { data: profilesData, isPending: isProfilesLoading } = useListCertificateProfiles({
    enabled: !applicationId
  });
  const {
    data: appProfiles = [],
    isPending: isAppProfilesLoading,
    refetch: refetchAppProfiles
  } = useListPkiApplicationProfiles(applicationId ?? "");
  const { data: appPermission } = useGetPkiApplicationPermissions(applicationId ?? "");
  const canManageAppProfiles = appPermission?.permission.can(
    PkiApplicationResourceActions.ManageProfiles,
    PkiApplicationResourceSub.Application
  );
  const attach = useAttachPkiApplicationProfiles();
  const [attachedProfileId, setAttachedProfileId] = useState<string>();
  const creationLabel = applicationId ? "Create and Attach Profile" : "Create New Profile";
  const profileCreation = useProfileCreation<ProfileOption>(
    async (profile) => {
      let { slug } = profile;
      if (applicationId) {
        if (!canManageAppProfiles) {
          throw new Error(
            "The profile was created, but you no longer have permission to attach it to this application."
          );
        }
        if (attachedProfileId !== profile.id) {
          try {
            await attach.mutateAsync({ applicationId, profileIds: [profile.id] });
          } catch (error) {
            let message =
              "The profile was created, but attachment failed. Retry to attach it to this application.";
            if (axios.isAxiosError<{ message?: unknown }>(error)) {
              if (!error.response) {
                message =
                  "The profile was created, but no response was received for the attachment request. Check your connection to Infisical, then retry.";
              } else if (typeof error.response.data?.message === "string") {
                const apiMessage = error.response.data.message.trim();
                if (apiMessage) {
                  message = `The profile was created, but attachment failed: ${apiMessage}`;
                }
              }
            }
            throw new Error(message);
          }
          setAttachedProfileId(profile.id);
        }
        const result = await refetchAppProfiles();
        const listedProfile = result.data?.find((option) => option.profileId === profile.id);
        if (result.isError || !listedProfile) {
          throw new Error(
            "The profile was attached, but the available profiles could not be refreshed. Retry to load and select it."
          );
        }
        slug = listedProfile.profileSlug;
      }
      setValue(
        "conditions.0.profileNames",
        [...new Set([...getValues("conditions.0.profileNames"), slug])],
        {
          shouldDirty: true,
          shouldValidate: true
        }
      );
    },
    { mode: applicationId ? "create-and-attach" : "create-only" }
  );

  const profileOptions: ProfileOption[] = useMemo(() => {
    if (applicationId) {
      return appProfiles.map((p) => ({ label: p.profileSlug, value: p.profileSlug }));
    }
    return (
      profilesData?.certificateProfiles?.map((profile) => ({
        label: profile.slug,
        value: profile.slug
      })) || []
    );
  }, [applicationId, appProfiles, profilesData?.certificateProfiles]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex w-full gap-4">
        <Controller
          control={control}
          name="name"
          render={({ field, fieldState: { error } }) => (
            <Field className="flex-1">
              <FieldLabel htmlFor="policy-name">
                Policy Name <span className="text-danger">*</span>
              </FieldLabel>
              <FieldContent>
                <Input
                  {...field}
                  id="policy-name"
                  placeholder="Enter policy name"
                  autoComplete="off"
                  name="policy-name"
                  isError={Boolean(error)}
                />
                <FieldError errors={[error]} />
              </FieldContent>
            </Field>
          )}
        />

        <Controller
          control={control}
          name="maxRequestTtl"
          render={({ field, fieldState: { error } }) => (
            <Field className="w-auto">
              <TtlFormLabel label="Max. Request TTL" />
              <FieldContent>
                <Input
                  {...field}
                  value={field.value || ""}
                  placeholder="e.g., 7d"
                  isError={Boolean(error)}
                  onChange={(e) => {
                    if (!e.target.value || e.target.value === "") {
                      field.onChange(null);
                      return;
                    }
                    field.onChange(e.target.value);
                  }}
                />
                <FieldDescription isOpen={!error}>
                  Maximum time a request can be pending (optional)
                </FieldDescription>
                <FieldError errors={[error]} />
              </FieldContent>
            </Field>
          )}
        />
      </div>

      <Controller
        control={control}
        name="policyType"
        render={({ field: { onChange, ...field } }) => {
          let pickerValue: string = operation ?? CertRequestPolicyOperation.Issuance;
          if (policyType === ApprovalPolicyType.CertRevocation)
            pickerValue = REVOCATION_PICKER_VALUE;
          if (policyType === ApprovalPolicyType.CertDeletion) pickerValue = DELETION_PICKER_VALUE;
          return (
            <Field>
              <FieldLabel htmlFor="policy-type">Policy Type</FieldLabel>
              <FieldContent>
                <Select
                  value={pickerValue}
                  name={field.name}
                  onValueChange={(value) => {
                    if (value === REVOCATION_PICKER_VALUE || value === DELETION_PICKER_VALUE) {
                      onChange(
                        value === REVOCATION_PICKER_VALUE
                          ? ApprovalPolicyType.CertRevocation
                          : ApprovalPolicyType.CertDeletion
                      );
                      setValue("operation", undefined);
                      return;
                    }
                    onChange(ApprovalPolicyType.CertRequest);
                    setValue("operation", value as CertRequestPolicyOperation);
                  }}
                  disabled={isEditing}
                >
                  <SelectTrigger id="policy-type" ref={field.ref} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={CertRequestPolicyOperation.Issuance}>
                      {getCertPolicyTypeLabel(
                        ApprovalPolicyType.CertRequest,
                        CertRequestPolicyOperation.Issuance
                      )}
                    </SelectItem>
                    <SelectItem value={CertRequestPolicyOperation.Renewal}>
                      {getCertPolicyTypeLabel(
                        ApprovalPolicyType.CertRequest,
                        CertRequestPolicyOperation.Renewal
                      )}
                    </SelectItem>
                    {applicationId && (
                      <SelectItem value={REVOCATION_PICKER_VALUE}>
                        {getCertPolicyTypeLabel(ApprovalPolicyType.CertRevocation)}
                      </SelectItem>
                    )}
                    {applicationId && (
                      <SelectItem value={DELETION_PICKER_VALUE}>
                        {getCertPolicyTypeLabel(ApprovalPolicyType.CertDeletion)}
                      </SelectItem>
                    )}
                  </SelectContent>
                </Select>
                <FieldDescription>
                  {isEditing
                    ? "A policy's type can't be changed after it's created."
                    : POLICY_TYPE_DESCRIPTION[pickerValue]}
                </FieldDescription>
              </FieldContent>
            </Field>
          );
        }}
      />

      <Controller
        control={control}
        name="conditions.0.profileNames"
        render={({ field: profileField, fieldState: { error } }) => (
          <Field>
            <FieldLabel htmlFor="policy-profile-names">
              Certificate Profiles <span className="text-danger">*</span>
            </FieldLabel>
            <FieldContent>
              <Combobox
                ref={profileField.ref}
                id="policy-profile-names"
                onBlur={profileField.onBlur}
                multiple
                isError={Boolean(error)}
                isLoading={applicationId ? isAppProfilesLoading : isProfilesLoading}
                options={profileOptions}
                getOptionValue={(option) => option.value}
                getOptionLabel={(option) => option.label}
                value={profileField.value.map((slug) => ({ label: slug, value: slug }))}
                onValueChange={(selected) => {
                  profileField.onChange(selected.map((opt) => opt.value));
                }}
                placeholder="Select certificate profiles..."
                emptyMessage="No profiles found"
                creation={
                  (!applicationId || canManageAppProfiles) && profileCreation
                    ? {
                        ...profileCreation,
                        emptyLabel: creationLabel,
                        formatLabel: () => creationLabel
                      }
                    : undefined
                }
              />
              <FieldDescription isOpen={!error}>
                {PROFILES_DESCRIPTION[policyType] ??
                  "Policy applies to certificates issued from these selected profiles"}
              </FieldDescription>
              <FieldError errors={[error]} />
            </FieldContent>
          </Field>
        )}
      />

      {!isCertificateActionPolicy && (
        <Controller
          control={control}
          name="bypassForMachineIdentities"
          render={({ field: { value, onChange } }) => (
            <Field orientation="horizontal" className="mt-2">
              <Checkbox
                id="bypassForMachineIdentities"
                variant="project"
                isChecked={value}
                onCheckedChange={onChange}
              />
              <FieldContent>
                <FieldLabel htmlFor="bypassForMachineIdentities" className="cursor-pointer">
                  Bypass approval for machine identities
                </FieldLabel>
                <FieldDescription>
                  When enabled, this policy doesn&apos;t hold certificates that machine identities{" "}
                  {BYPASS_ACTION[operation ?? CertRequestPolicyOperation.Issuance]}
                </FieldDescription>
              </FieldContent>
            </Field>
          )}
        />
      )}
    </div>
  );
};
