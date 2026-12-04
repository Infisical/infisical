import { Controller, useFormContext, useWatch } from "react-hook-form";

import { SecretSyncConnectionField } from "@app/components/secret-syncs/forms/SecretSyncConnectionField";
import {
  Combobox,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel
} from "@app/components/v3";
import {
  useBuildkiteConnectionListClusters,
  useBuildkiteConnectionListOrganizations,
  useBuildkiteConnectionListPipelines
} from "@app/hooks/api/appConnections/buildkite";
import { SecretSync } from "@app/hooks/api/secretSyncs";

import { TSecretSyncForm } from "../schemas";

export const BuildkiteSyncFields = () => {
  const { control, setValue } = useFormContext<
    TSecretSyncForm & { destination: SecretSync.Buildkite }
  >();

  const connectionId = useWatch({ name: "connection.id", control });
  const organizationSlug = useWatch({ name: "destinationConfig.organizationSlug", control });
  const clusterId = useWatch({ name: "destinationConfig.clusterId", control });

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

  const {
    data: pipelines = [],
    isPending: isPipelinesLoading,
    error: pipelinesError
  } = useBuildkiteConnectionListPipelines(connectionId, organizationSlug, clusterId, {
    enabled: Boolean(connectionId && organizationSlug && clusterId)
  });

  const resetCluster = () => {
    setValue("destinationConfig.clusterId", "");
    setValue("destinationConfig.clusterName", "");
    setValue("destinationConfig.pipelines", []);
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
                  setValue("destinationConfig.pipelines", []);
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
      <Controller
        name="destinationConfig.pipelines"
        control={control}
        render={({ field: { value, onChange }, fieldState: { error } }) => (
          <Field>
            <FieldLabel
              id="secret-sync-buildkite-pipelines-label"
              htmlFor="secret-sync-buildkite-pipelines"
            >
              Pipelines (optional)
            </FieldLabel>
            <FieldContent>
              <Combobox
                aria-labelledby="secret-sync-buildkite-pipelines-label"
                aria-describedby="secret-sync-buildkite-pipelines-description"
                id="secret-sync-buildkite-pipelines"
                isError={Boolean(error)}
                isLoading={
                  isPipelinesLoading && Boolean(connectionId && organizationSlug && clusterId)
                }
                isDisabled={!connectionId || !organizationSlug || !clusterId}
                multiple
                value={value ?? []}
                onValueChange={(options) =>
                  onChange(options.map((option) => ({ id: option.id, name: option.name })))
                }
                options={pipelines}
                placeholder="Select pipelines..."
                emptyMessage={
                  pipelinesError
                    ? "Unable to load Buildkite pipelines. Check that the connection's API access token has the read_pipelines scope."
                    : undefined
                }
                getOptionLabel={(option) => option.name}
                getOptionValue={(option) => option.id}
                getOptionKeywords={(option) => [option.id]}
                modal
              />
              <FieldDescription id="secret-sync-buildkite-pipelines-description">
                Only these pipelines can read the synced secrets. If you select none, Infisical
                creates secrets without an access policy and doesn&apos;t change the policies of
                existing secrets.
              </FieldDescription>
              <FieldError id="secret-sync-buildkite-pipelines-error" errors={[error]} />
            </FieldContent>
          </Field>
        )}
      />
    </FieldGroup>
  );
};
