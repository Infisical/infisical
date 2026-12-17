import { useState } from "react";
import { Controller, useWatch } from "react-hook-form";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Inline } from "@infisical/cipher/ui/layout";
import { Select } from "@infisical/cipher/ui/select";
import axios from "axios";

import { useDebounce } from "@app/hooks";
import {
  GITLAB_GROUP_ACCESS_TOKEN_SCOPES,
  GITLAB_TOKEN_ACCESS_LEVEL_LABELS,
  GitLabTokenAccessLevel
} from "@app/hooks/api/secretRotationsV2/types/gitlab-group-access-token-rotation";
import { GitLabTokenScope } from "@app/hooks/api/secretRotationsV2/types/gitlab-service-account-token-rotation";

import { useV4Adapter } from "../../../../../../data/adapters";
import {
  ReviewSection,
  RotationField,
  type RotationViews,
  SecretsMappingFields,
  TextField,
  useConnectionId,
  useIsUpdate,
  useRotationForm
} from "../fields";
import { ROTATION_TEMPLATES } from "../model";
import {
  GITLAB_TOKEN_DESCRIPTION_MAX_LENGTH,
  GITLAB_TOKEN_NAME_MAX_LENGTH,
  SecretRotation
} from "../schemas";

const GITLAB_GROUP_LIST_LIMIT = 20;
const GITLAB_SEARCH_DEBOUNCE_MS = 500;
const GITLAB_SERVICE_ACCOUNT_TOKEN_SCOPES = Object.values(GitLabTokenScope);

type GitLabTokenParameters = {
  groupId?: string;
  serviceAccountId?: string;
  name?: string;
  description?: string;
  scopes?: GitLabTokenScope[];
  accessLevel?: GitLabTokenAccessLevel;
};

const useParameters = () => {
  const { control } = useRotationForm();
  return (useWatch({ control, name: "parameters" }) ?? {}) as GitLabTokenParameters;
};

const useGroups = (search?: string) => {
  const connectionId = useConnectionId();
  return useV4Adapter("secrets").useGitLabGroups(
    { connectionId: connectionId ?? "", search, limit: GITLAB_GROUP_LIST_LIMIT },
    { enabled: Boolean(connectionId) }
  );
};

const useServiceAccounts = (groupId: string | undefined, enabled = true) => {
  const connectionId = useConnectionId();
  return useV4Adapter("secrets").useGitLabGroupServiceAccounts(
    { connectionId: connectionId ?? "", groupId: groupId ?? "" },
    { enabled: Boolean(enabled && connectionId && groupId) }
  );
};

function ConnectionAlert() {
  return (
    <Alert tone="info" title="Connection requirements">
      Use a connection with a personal access token or OAuth whose user has the Owner role on the
      group.
    </Alert>
  );
}

function GroupField({ onGroupChange }: { onGroupChange?: () => void }) {
  const { control } = useRotationForm();
  const connectionId = useConnectionId();
  const isUpdate = useIsUpdate();
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search, GITLAB_SEARCH_DEBOUNCE_MS);
  const groups = useGroups(debouncedSearch || undefined);
  const loading = Boolean(connectionId) && (search !== debouncedSearch || groups.isPending);
  const emptyText = groups.error ? "Unable to load GitLab groups. Try again." : "No groups found.";
  return (
    <Controller
      control={control}
      name="parameters.groupId"
      render={({ field, fieldState: { error } }) => (
        <RotationField
          label="Group"
          tooltip="Groups where the connection's user has the Owner role. Search by name to find more."
          description={isUpdate ? "Cannot be updated." : undefined}
          error={error?.message}
        >
          <Combobox
            ref={field.ref}
            label="Group"
            value={field.value ?? ""}
            selectedLabel={
              groups.data?.find((group) => group.id === field.value)?.fullPath ?? field.value
            }
            onValueChange={(value) => {
              if (value === field.value) return;
              field.onChange(value);
              if (!value) setSearch("");
              onGroupChange?.();
            }}
            options={(groups.data ?? []).map((group) => ({
              value: group.id,
              label: group.fullPath
            }))}
            placeholder="Search for a group..."
            emptyText={emptyText}
            noMatchText={groups.error ? emptyText : "No groups match your search."}
            loading={loading}
            onSearch={setSearch}
            clearable
            clearLabel="Clear group"
            disabled={!connectionId || isUpdate}
            invalid={Boolean(error)}
          />
        </RotationField>
      )}
    />
  );
}

function ServiceAccountField() {
  const { control } = useRotationForm();
  const isUpdate = useIsUpdate();
  const { groupId } = useParameters();
  const accounts = useServiceAccounts(groupId);
  const errorMessage = axios.isAxiosError(accounts.error)
    ? ((accounts.error.response?.data as { message?: string } | undefined)?.message ??
      "Unable to load service accounts. Try again.")
    : undefined;
  return (
    <Controller
      control={control}
      name="parameters.serviceAccountId"
      render={({ field, fieldState: { error } }) => (
        <RotationField
          label="Service Account"
          description={isUpdate ? "Cannot be updated." : undefined}
          error={error?.message}
        >
          <Combobox
            ref={field.ref}
            label="Service Account"
            value={field.value ?? ""}
            selectedLabel={field.value || undefined}
            onValueChange={field.onChange}
            options={(accounts.data ?? []).map((account) => ({
              value: account.id,
              label: account.name,
              description: `@${account.username}`,
              keywords: [account.username]
            }))}
            placeholder="Select a service account..."
            emptyText={errorMessage ?? "This group has no service accounts."}
            loading={Boolean(groupId) && accounts.isPending}
            disabled={!groupId || isUpdate}
            invalid={Boolean(error)}
          />
        </RotationField>
      )}
    />
  );
}

function TokenSettingsFields({ scopes }: { scopes: GitLabTokenScope[] }) {
  const { control } = useRotationForm();
  return (
    <>
      <TextField
        name="parameters.name"
        label="Token Name"
        tooltip="A timestamp is appended so each rotated token is distinct."
        placeholder="infisical-rotated-token"
        maxLength={GITLAB_TOKEN_NAME_MAX_LENGTH}
      />
      <TextField
        name="parameters.description"
        label="Token Description"
        optional
        maxLength={GITLAB_TOKEN_DESCRIPTION_MAX_LENGTH}
      />
      <Controller
        control={control}
        name="parameters.scopes"
        render={({ field, fieldState: { error } }) => (
          <RotationField label="Scopes" error={error?.message}>
            <Combobox
              ref={field.ref}
              multiple
              label="Scopes"
              value={field.value ?? []}
              onValueChange={field.onChange}
              options={scopes.map((scope) => ({ value: scope, label: scope }))}
              placeholder="Select scopes..."
              invalid={Boolean(error)}
            />
          </RotationField>
        )}
      />
    </>
  );
}

function ServiceAccountTokenParameters() {
  const { setValue } = useRotationForm();
  return (
    <>
      <ConnectionAlert />
      <GroupField
        onGroupChange={() => setValue("parameters.serviceAccountId", "", { shouldValidate: false })}
      />
      <ServiceAccountField />
      <TokenSettingsFields scopes={GITLAB_SERVICE_ACCOUNT_TOKEN_SCOPES} />
    </>
  );
}

function GroupAccessTokenParameters() {
  const { control } = useRotationForm();
  return (
    <>
      <ConnectionAlert />
      <GroupField />
      <TokenSettingsFields scopes={GITLAB_GROUP_ACCESS_TOKEN_SCOPES} />
      <Controller
        control={control}
        name="parameters.accessLevel"
        defaultValue={GitLabTokenAccessLevel.Maintainer}
        render={({ field, fieldState: { error } }) => (
          <RotationField label="Role" error={error?.message}>
            <Select
              value={String(field.value)}
              onValueChange={(value) => {
                if (!value) return;
                field.onChange(Number(value));
              }}
              options={Object.entries(GITLAB_TOKEN_ACCESS_LEVEL_LABELS).map(
                ([accessLevel, label]) => ({ value: accessLevel, label })
              )}
              invalid={Boolean(error)}
            />
          </RotationField>
        )}
      />
    </>
  );
}

const tokenRows: [string, string][] = [
  ["Token ID", "tokenId"],
  ["Token", "token"]
];

const mappings = (type: SecretRotation) =>
  function Mappings() {
    const template = ROTATION_TEMPLATES[type].secretsMapping;
    return (
      <SecretsMappingFields
        items={tokenRows.map(([name, key]) => ({ name, key, placeholder: template[key] }))}
      />
    );
  };

function TokenReview() {
  const { control } = useRotationForm();
  const [type, secretsMapping] = useWatch({ control, name: ["type", "secretsMapping"] }) as [
    SecretRotation,
    Record<string, string> | undefined
  ];
  const parameters = useParameters();
  const groups = useGroups();
  const accounts = useServiceAccounts(
    parameters.groupId,
    type === SecretRotation.GitLabServiceAccountToken
  );
  const group = groups.data?.find(({ id }) => id === parameters.groupId);
  const account = accounts.data?.find(({ id }) => id === parameters.serviceAccountId);
  return (
    <>
      <ReviewSection
        label="Parameters"
        items={[
          ["Group", group?.fullPath ?? parameters.groupId],
          ...(parameters.serviceAccountId
            ? [
                [
                  "Service Account",
                  account ? `${account.name} (@${account.username})` : parameters.serviceAccountId
                ] as const
              ]
            : []),
          ["Token Name", parameters.name],
          ...(parameters.description
            ? [["Token Description", parameters.description] as const]
            : []),
          [
            "Scopes",
            parameters.scopes?.length ? (
              <Inline gap={4}>
                {parameters.scopes.map((scope) => (
                  <Badge key={scope} tone="soft">
                    {scope}
                  </Badge>
                ))}
              </Inline>
            ) : undefined
          ],
          ...(parameters.accessLevel !== undefined
            ? [["Role", GITLAB_TOKEN_ACCESS_LEVEL_LABELS[parameters.accessLevel]] as const]
            : [])
        ]}
      />
      <ReviewSection
        label="Secrets Mapping"
        items={tokenRows.map(([label, key]) => [label, secretsMapping?.[key]] as const)}
      />
    </>
  );
}

export const gitLabRotationViews = {
  [SecretRotation.GitLabServiceAccountToken]: {
    Parameters: ServiceAccountTokenParameters,
    Mappings: mappings(SecretRotation.GitLabServiceAccountToken),
    Review: TokenReview
  },
  [SecretRotation.GitLabGroupAccessToken]: {
    Parameters: GroupAccessTokenParameters,
    Mappings: mappings(SecretRotation.GitLabGroupAccessToken),
    Review: TokenReview
  }
} satisfies Partial<Record<SecretRotation, RotationViews>>;
