import { Controller, useFormContext, useWatch } from "react-hook-form";

import { SecretSyncConnectionField } from "@app/components/secret-syncs/forms/SecretSyncConnectionField";
import {
  Combobox,
  Field,
  FieldContent,
  FieldError,
  FieldGroup,
  FieldLabel
} from "@app/components/v3";
import {
  useBuildkiteConnectionListClusters,
  useBuildkiteConnectionListOrganizations
} from "@app/hooks/api/appConnections/buildkite";
import { SecretSync } from "@app/hooks/api/secretSyncs";

import { TSecretSyncForm } from "../schemas";

export const BuildkiteSyncFields = () => {
  const { control, setValue } = useFormContext<
    TSecretSyncForm & { destination: SecretSync.Buildkite }
  >();

  const connectionId = useWatch({ name: "connection.id", control });
  const organizationSlug = useWatch({ name: "destinationConfig.organizationSlug", control });

  const {
    data: organizations = [],
    isPending: isOrganizationsLoading,
    error: organizationsError
  } = useBuildkiteConnectionListOrganizations(connectionId, {
    enabled: Boolean(connectionId)
  });

  const {
    data: clusters = [],
    isPending: isClustersLoading,
    error: clustersError
  } = useBuildkiteConnectionListClusters(connectionId, organizationSlug, {
    enabled: Boolean(connectionId && organizationSlug)
  });

  const resetCluster = () => {
    setValue("destinationConfig.clusterId", "");
    setValue("destinationConfig.clusterName", "");
  };

  return (
    <FieldGroup>
      <SecretSyncConnectionField
        onChange={() => {
          setValue("destinationConfig.organizationSlug", "");
          resetCluster();
        }}
      />
      <Controller
        name="destinationConfig.organizationSlug"
        control={control}
        render={({ field: { value, onChange }, fieldState: { error } }) => (
          <Field>
            <FieldLabel
              id="secret-sync-buildkite-organization-label"
              htmlFor="secret-sync-buildkite-organization"
            >
              Organization
            </FieldLabel>
            <FieldContent>
              <Combobox
                aria-labelledby="secret-sync-buildkite-organization-label"
                aria-describedby={error ? "secret-sync-buildkite-organization-error" : undefined}
                id="secret-sync-buildkite-organization"
                isError={Boolean(error)}
                isLoading={isOrganizationsLoading && Boolean(connectionId)}
                isDisabled={!connectionId}
                value={organizations.find((organization) => organization.slug === value) ?? null}
                onValueChange={(option) => {
                  onChange(option?.slug ?? "");
                  resetCluster();
                }}
                options={organizations}
                placeholder="Select an organization..."
                emptyMessage={
                  organizationsError
                    ? "Unable to load Buildkite organizations. Check the connection's API access token."
                    : undefined
                }
                getOptionLabel={(option) => option.name}
                getOptionValue={(option) => option.slug}
                getOptionKeywords={(option) => [option.slug]}
                modal
              />
              <FieldError id="secret-sync-buildkite-organization-error" errors={[error]} />
            </FieldContent>
          </Field>
        )}
      />
      <Controller
        name="destinationConfig.clusterId"
        control={control}
        render={({ field: { value, onChange }, fieldState: { error } }) => (
          <Field>
            <FieldLabel
              id="secret-sync-buildkite-cluster-label"
              htmlFor="secret-sync-buildkite-cluster"
            >
              Cluster
            </FieldLabel>
            <FieldContent>
              <Combobox
                aria-labelledby="secret-sync-buildkite-cluster-label"
                aria-describedby={error ? "secret-sync-buildkite-cluster-error" : undefined}
                id="secret-sync-buildkite-cluster"
                isError={Boolean(error)}
                isLoading={isClustersLoading && Boolean(connectionId && organizationSlug)}
                isDisabled={!connectionId || !organizationSlug}
                value={clusters.find((cluster) => cluster.id === value) ?? null}
                onValueChange={(option) => {
                  onChange(option?.id ?? "");
                  setValue("destinationConfig.clusterName", option?.name ?? "");
                }}
                options={clusters}
                placeholder="Select a cluster..."
                emptyMessage={
                  clustersError
                    ? "Unable to load Buildkite clusters. Check that the connection's API access token can read this organization's clusters."
                    : undefined
                }
                getOptionLabel={(option) => option.name}
                getOptionValue={(option) => option.id}
                getOptionKeywords={(option) => [option.id]}
                modal
              />
              <FieldError id="secret-sync-buildkite-cluster-error" errors={[error]} />
            </FieldContent>
          </Field>
        )}
      />
    </FieldGroup>
  );
};
