import { TrashIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { ProjectPermissionCan } from "@app/components/permissions";
import { DeleteSecretScanningDataSourceModal } from "@app/components/secret-scanning/DeleteSecretScanningDataSourceModal";
import {
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldTitle,
  Toggle
} from "@app/components/v3";
import { ProjectPermissionSub, useProjectPermission } from "@app/context";
import { ProjectPermissionSecretScanningDataSourceActions } from "@app/context/ProjectPermissionContext/types";
import {
  doesDataSourceSupportDiscovery,
  RESOURCE_DESCRIPTION_HELPER,
  SECRET_SCANNING_DATA_SOURCE_MAP
} from "@app/helpers/secretScanningV2";
import { usePopUp } from "@app/hooks";
import { AlertResourceType } from "@app/hooks/api/alerts";
import {
  TSecretScanningDataSource,
  TUpdateSecretScanningDataSourceDTO,
  useUpdateSecretScanningDataSource
} from "@app/hooks/api/secretScanningV2";
import { AlertAction } from "@app/views/Alerts";

import { DataSourceConfigDisplay } from "./DataSourceConfigDisplay";
import { DataSourceDetailsCard } from "./DataSourceDetailsCard";

type TScanToggleUpdate = Pick<
  TUpdateSecretScanningDataSourceDTO,
  "isHistoricalScanEnabled" | "isScanNewCommitsEnabled" | "isDiscoveryEnabled" | "config"
>;

type TScanToggle = {
  name: string;
  label: string;
  description: string;
  isEnabled: boolean;
  isDisabled?: boolean;
  toUpdate: (isEnabled: boolean) => TScanToggleUpdate;
};

type Props = {
  dataSource: TSecretScanningDataSource;
  onDeleted: () => void;
};

export const SecretScanningDataSourceSettings = ({ dataSource, onDeleted }: Props) => {
  const { permission } = useProjectPermission();
  const canEdit = permission.can(
    ProjectPermissionSecretScanningDataSourceActions.Edit,
    ProjectPermissionSub.SecretScanningDataSources
  );

  const { popUp, handlePopUpOpen, handlePopUpToggle } = usePopUp(["deleteDataSource"] as const);

  const updateDataSource = useUpdateSecretScanningDataSource();

  const { name: platform } = SECRET_SCANNING_DATA_SOURCE_MAP[dataSource.type];
  const { pluralNoun, pluralTitle } = RESOURCE_DESCRIPTION_HELPER[dataSource.type];
  const supportsDiscovery = doesDataSourceSupportDiscovery(dataSource);

  const handleToggle = async (
    { label, toUpdate }: Pick<TScanToggle, "label" | "toUpdate">,
    isEnabled: boolean
  ) => {
    await updateDataSource.mutateAsync({
      dataSourceId: dataSource.id,
      type: dataSource.type,
      projectId: dataSource.projectId,
      ...toUpdate(isEnabled)
    });

    createNotification({
      text: `${label} ${isEnabled ? "enabled" : "disabled"}`,
      type: "success"
    });
  };

  const scanToggles: TScanToggle[] = [
    {
      name: "isScanNewCommitsEnabled",
      label: "Scan New Commits",
      description: `Trigger a diff scan on every new commit, across new and existing ${pluralNoun}.`,
      isEnabled: dataSource.isScanNewCommitsEnabled,
      toUpdate: (isEnabled) => ({ isScanNewCommitsEnabled: isEnabled })
    },
    {
      name: "isScanMergeCommitsEnabled",
      label: "Scan Merge Commits",
      description:
        "Scan the changes merge commits bring in. If this is off, changes made while resolving a merge conflict aren't scanned.",
      isEnabled: dataSource.config.isScanMergeCommitsEnabled,
      isDisabled: !dataSource.isScanNewCommitsEnabled,
      // An update replaces the whole config, so the rest of it is sent unchanged.
      toUpdate: (isEnabled) => ({
        config: { ...dataSource.config, isScanMergeCommitsEnabled: isEnabled }
      })
    },
    {
      name: "isHistoricalScanEnabled",
      label: "Historical Scan",
      description: `Scan newly added ${pluralNoun} for existing secrets as soon as they're enabled.`,
      isEnabled: dataSource.isHistoricalScanEnabled,
      toUpdate: (isEnabled) => ({ isHistoricalScanEnabled: isEnabled })
    },
    {
      name: "isDiscoveryEnabled",
      label: `Discover New ${pluralTitle}`,
      isDisabled: !supportsDiscovery,
      description: supportsDiscovery
        ? `Automatically enable scanning for new ${pluralNoun} added to ${platform}.`
        : "GitLab only reports new projects through group webhooks, so discovery needs a group-scoped data source.",
      isEnabled: dataSource.isDiscoveryEnabled,
      toUpdate: (isEnabled) => ({ isDiscoveryEnabled: isEnabled })
    }
  ];

  return (
    <>
      <div className="flex flex-col gap-5">
        <DataSourceDetailsCard dataSource={dataSource} canEdit={canEdit} />

        <Card>
          <CardHeader>
            <CardTitle>Scanning</CardTitle>
            <CardDescription>
              Choose which {pluralNoun} and commits are scanned for secrets.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <FieldGroup>
              <DataSourceConfigDisplay dataSource={dataSource} />
              {scanToggles.map(({ name, label, description, isEnabled, isDisabled, toUpdate }) => (
                <Field key={name} orientation="horizontal" data-disabled={!canEdit || isDisabled}>
                  <FieldContent>
                    <FieldTitle id={`data-source-${name}-title`}>{label}</FieldTitle>
                    <FieldDescription id={`data-source-${name}-help`}>
                      {description}
                    </FieldDescription>
                  </FieldContent>
                  <Toggle
                    id={`data-source-${name}`}
                    variant="ss"
                    checked={isEnabled && !isDisabled}
                    onCheckedChange={(checked) => handleToggle({ label, toUpdate }, checked)}
                    disabled={!canEdit || isDisabled || updateDataSource.isPending}
                    aria-labelledby={`data-source-${name}-title`}
                    aria-describedby={`data-source-${name}-help`}
                  />
                </Field>
              ))}
            </FieldGroup>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Notifications</CardTitle>
            <CardDescription>
              Choose who&apos;s alerted when a scan of {dataSource.name} finds secrets or fails.
            </CardDescription>
            <CardAction>
              <AlertAction
                resourceType={AlertResourceType.SecretScanning}
                resourceId={dataSource.id}
                projectId={dataSource.projectId}
                renderPermissionGate={(render) => (
                  <ProjectPermissionCan
                    I={ProjectPermissionSecretScanningDataSourceActions.Edit}
                    a={ProjectPermissionSub.SecretScanningDataSources}
                  >
                    {render}
                  </ProjectPermissionCan>
                )}
              />
            </CardAction>
          </CardHeader>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Danger Zone</CardTitle>
            <CardDescription>
              Stop scanning {dataSource.name} and permanently delete its findings and scan history.
              A secret also found in another data source keeps its locations there.
            </CardDescription>
            <CardAction>
              <ProjectPermissionCan
                I={ProjectPermissionSecretScanningDataSourceActions.Delete}
                a={ProjectPermissionSub.SecretScanningDataSources}
              >
                {(isAllowed) => (
                  <Button
                    variant="danger"
                    isDisabled={!isAllowed}
                    onClick={() => handlePopUpOpen("deleteDataSource")}
                  >
                    <TrashIcon />
                    Delete Data Source
                  </Button>
                )}
              </ProjectPermissionCan>
            </CardAction>
          </CardHeader>
        </Card>
      </div>
      <DeleteSecretScanningDataSourceModal
        dataSource={dataSource}
        isOpen={popUp.deleteDataSource.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("deleteDataSource", isOpen)}
        onComplete={onDeleted}
      />
    </>
  );
};
