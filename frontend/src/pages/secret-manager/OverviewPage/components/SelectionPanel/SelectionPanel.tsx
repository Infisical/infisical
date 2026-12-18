import { useMemo, useState } from "react";
import { subject } from "@casl/ability";
import { AxiosError } from "axios";
import {
  ChevronDownIcon,
  ClipboardIcon,
  CopyPlus,
  FolderInputIcon,
  TagsIcon,
  TrashIcon
} from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  SelectedActionBar,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import {
  ProjectPermissionActions,
  ProjectPermissionSub,
  useProject,
  useProjectPermission,
  useSubscription
} from "@app/context";
import { ProjectPermissionSecretActions } from "@app/context/ProjectPermissionContext/types";
import { copyToClipboard } from "@app/helpers/clipboard";
import { usePopUp } from "@app/hooks";
import { useDeleteSecretBatch } from "@app/hooks/api";
import { fetchDashboardProjectSecretsByKeys } from "@app/hooks/api/dashboard/queries";
import { ProjectSecretsImportedBy, UsedBySecretSyncs } from "@app/hooks/api/dashboard/types";
import { ProjectEnv } from "@app/hooks/api/projects/types";
import { PendingAction } from "@app/hooks/api/secretFolders/types";
import { TSecretRotationV2 } from "@app/hooks/api/secretRotationsV2";
import { useCreateCommit } from "@app/hooks/api/secrets/mutations";
import { SecretType, SecretV3RawSanitized, TSecretFolder } from "@app/hooks/api/types";
import { hasSecretReadValueOrDescribePermission } from "@app/lib/fn/permission";
import type {
  CopySecretsFolder,
  CopySecretsInvocation,
  CopySecretsSource
} from "@app/pages/secret-manager/OverviewPage/components/CopySecretsSheet";
import {
  BulkDeleteDialog,
  type BulkDeleteOutcome,
  BulkTagDialog,
  MoveSecretsModal
} from "@app/pages/secret-manager/OverviewPage/components/SelectionPanel/components";

import {
  overviewCountBucket,
  overviewResponsePhase,
  useOverviewTelemetry
} from "../../OverviewTelemetry";

export enum EntryType {
  FOLDER = "folder",
  SECRET = "secret",
  SECRET_ROTATION = "secretRotation"
}

type Props = {
  secretPath: string;
  resetSelectedEntries: () => void;
  keepSelectedEntries: (
    keep: { type: EntryType.FOLDER | EntryType.SECRET; name: string; environment: string }[]
  ) => void;
  selectedEntries: {
    [EntryType.FOLDER]: Record<string, Record<string, TSecretFolder>>;
    [EntryType.SECRET]: Record<string, Record<string, SecretV3RawSanitized>>;
    [EntryType.SECRET_ROTATION]: Record<string, Record<string, TSecretRotationV2>>;
  };
  importedBy?: ProjectSecretsImportedBy[] | null;
  usedBySecretSyncs?: UsedBySecretSyncs[];
  secretsToDeleteKeys: string[];
  visibleEnvs: ProjectEnv[];
  isImportedSecretPresentInEnv: (environmentSlug: string, secretKey: string) => boolean;
  onCopySecrets: (invocation: CopySecretsInvocation) => void;
};

export const SelectionPanel = ({
  secretPath,
  resetSelectedEntries,
  keepSelectedEntries,
  selectedEntries,
  importedBy,
  secretsToDeleteKeys,
  usedBySecretSyncs = [],
  visibleEnvs,
  isImportedSecretPresentInEnv,
  onCopySecrets
}: Props) => {
  const telemetry = useOverviewTelemetry();
  const { permission } = useProjectPermission();
  const [isCopying, setIsCopying] = useState(false);
  const { subscription } = useSubscription();

  const [deleteOutcomes, setDeleteOutcomes] = useState<BulkDeleteOutcome[]>([]);
  const { handlePopUpOpen, handlePopUpToggle, handlePopUpClose, popUp } = usePopUp([
    "bulkDeleteEntries",
    "bulkMoveSecrets",
    "bulkTagSecrets"
  ] as const);

  const selectedFolderCount = Object.keys(selectedEntries.folder).length;
  const selectedKeysCount = Object.keys(selectedEntries.secret).length;
  const selectedRotationCount = Object.keys(selectedEntries.secretRotation).length;
  const isManagedSecretSelected = Object.values(selectedEntries.secret).some((record) =>
    Object.values(record).some((secret) => secret.isRotatedSecret || secret.isHoneyTokenSecret)
  );
  const isHoneyTokenSelected = Object.values(selectedEntries.secret).some((record) =>
    Object.values(record).some((secret) => secret.isHoneyTokenSecret)
  );

  const selectedCount = selectedFolderCount + selectedKeysCount + selectedRotationCount;
  const selectedEnvCount = new Set(
    [selectedEntries.folder, selectedEntries.secret, selectedEntries.secretRotation].flatMap(
      (entries) => Object.values(entries).flatMap((record) => Object.keys(record))
    )
  ).size;
  let selectedNoun = "items";
  if (selectedCount === selectedKeysCount)
    selectedNoun = selectedCount === 1 ? "secret" : "secrets";
  else if (selectedCount === selectedFolderCount)
    selectedNoun = selectedCount === 1 ? "folder" : "folders";
  const selectionLabel =
    selectedEnvCount > 1
      ? `${selectedCount} ${selectedNoun} in ${selectedEnvCount} environments`
      : undefined;

  const { currentProject, projectId } = useProject();
  const userAvailableEnvs = currentProject?.environments || [];
  const envName = (slug: string) =>
    userAvailableEnvs.find((env) => env.slug === slug)?.name ?? slug;
  const { mutateAsync: deleteBatchSecretV3 } = useDeleteSecretBatch();
  const { mutateAsync: createCommit } = useCreateCommit();

  // user should have the ability to delete secrets/folders in at least one of the envs
  const shouldShowDelete = userAvailableEnvs.some((env) =>
    permission.can(
      ProjectPermissionSecretActions.Delete,
      subject(ProjectPermissionSub.Secrets, {
        environment: env.slug,
        secretPath,
        secretName: "*",
        secretTags: ["*"]
      })
    )
  );

  const canEditSecretsInAnyEnv = userAvailableEnvs.some((env) =>
    permission.can(
      ProjectPermissionSecretActions.Edit,
      subject(ProjectPermissionSub.Secrets, {
        environment: env.slug,
        secretPath,
        secretName: "*",
        secretTags: ["*"]
      })
    )
  );
  const canReadTags = permission.can(ProjectPermissionActions.Read, ProjectPermissionSub.Tags);
  const isTagActionDisabled = !canEditSecretsInAnyEnv || !canReadTags;

  const usedBySecretSyncsFiltered = useMemo(() => {
    if (selectedKeysCount === 0 || usedBySecretSyncs.length === 0) return null;
    const envs = Object.values(selectedEntries.secret).flatMap((entries) => Object.keys(entries));
    return usedBySecretSyncs.filter((syncItem) => envs.includes(syncItem.environment));
  }, [selectedEntries, usedBySecretSyncs, selectedKeysCount]);

  const getDeleteModalTitle = () => {
    if (selectedFolderCount > 0 && selectedKeysCount > 0) {
      return "Bulk Delete Secrets and Folders";
    }
    if (selectedKeysCount > 0) {
      return "Bulk Delete Secrets";
    }
    return "Bulk Delete Folders";
  };

  const getDeleteModalDescription = () => {
    const target =
      visibleEnvs.length === 1
        ? `from ${visibleEnvs[0].name}`
        : "from each environment marked Delete below";
    const secrets = `${selectedKeysCount} selected secret${selectedKeysCount === 1 ? "" : "s"}`;
    const folders = `${selectedFolderCount} selected folder${selectedFolderCount === 1 ? "" : "s"}`;
    if (selectedFolderCount > 0 && selectedKeysCount > 0) {
      return `Delete ${secrets} and ${folders} ${target}.`;
    }
    if (selectedKeysCount > 0) {
      return `Delete ${secrets} ${target}.`;
    }
    return `Delete ${folders} ${target}.`;
  };

  const getDeleteModalSubTitle = () => {
    if (selectedFolderCount > 0) {
      if (subscription?.pitRecovery) {
        return "All selected folders and their contents will be removed. You can reverse this action by rolling back to a previous commit.";
      }
      return "All selected folders and their contents will be removed. Rolling back to a previous commit isn't available on your current plan. Upgrade to enable this feature.";
    }
    return undefined;
  };

  const handleBulkDelete = async () => {
    const flow = {
      action: "delete" as const,
      resourceType: "mixed" as const,
      source: "bulk" as const
    };
    const attempt = telemetry.startFlow({
      ...flow,
      countBucket: overviewCountBucket(selectedFolderCount + selectedKeysCount)
    });

    const operations = userAvailableEnvs.flatMap((env) => {
      const canDeleteFolders = permission.can(
        ProjectPermissionActions.Delete,
        subject(ProjectPermissionSub.SecretFolders, { environment: env.slug, secretPath })
      );
      const folders = canDeleteFolders
        ? Object.values(selectedEntries.folder)
            .map((folderRecord) => folderRecord[env.slug])
            .filter((folder): folder is TSecretFolder => Boolean(folder))
        : [];
      const secrets = Object.values(selectedEntries.secret)
        .map((secretRecord) => secretRecord[env.slug])
        .filter(
          (entry): entry is SecretV3RawSanitized =>
            Boolean(entry) &&
            !entry.isRotatedSecret &&
            !entry.isHoneyTokenSecret &&
            permission.can(
              ProjectPermissionSecretActions.Delete,
              subject(ProjectPermissionSub.Secrets, {
                environment: env.slug,
                secretPath,
                secretName: entry.key,
                secretTags: (entry.tags || []).map((tag) => tag.slug)
              })
            )
        );

      return [
        folders.length > 0 && {
          environment: env.slug,
          type: EntryType.FOLDER as const,
          names: folders.map((folder) => folder.name),
          run: async () => {
            const result = await createCommit({
              projectId,
              environment: env.slug,
              secretPath,
              pendingChanges: {
                secrets: [],
                folders: folders.map((folder) => ({
                  id: folder.id,
                  timestamp: Date.now(),
                  resourceType: "folder" as const,
                  type: PendingAction.Delete as const,
                  folderName: folder.name,
                  folderPath: secretPath
                }))
              },
              message: `Deleted ${folders.length} folder${folders.length === 1 ? "" : "s"}`
            });
            return Boolean(result?.approval);
          }
        },
        secrets.length > 0 && {
          environment: env.slug,
          type: EntryType.SECRET as const,
          names: secrets.map((secret) => secret.key),
          run: async () => {
            const result = await deleteBatchSecretV3({
              secretPath,
              projectId,
              environment: env.slug,
              secrets: secrets.map((secret) => ({ secretKey: secret.key, type: SecretType.Shared }))
            });
            return Boolean(result && "approval" in result);
          }
        }
      ].filter((operation) => operation !== false);
    });

    if (operations.length === 0) {
      handlePopUpClose("bulkDeleteEntries");
      createNotification({
        type: "info",
        text: "You don't have access to delete selected items"
      });
      return;
    }

    const outcomes = await Promise.all(
      operations.map(async ({ run, ...operation }): Promise<BulkDeleteOutcome> => {
        try {
          return { ...operation, status: (await run()) ? "held" : "deleted" };
        } catch (error) {
          return {
            ...operation,
            status: "failed",
            message: (error as AxiosError<{ message?: string }>)?.response?.data?.message
          };
        }
      })
    );

    const countOf = (status: BulkDeleteOutcome["status"]) =>
      outcomes
        .filter((outcome) => outcome.status === status)
        .reduce((total, outcome) => total + outcome.names.length, 0);
    attempt.flow({
      ...flow,
      phase: overviewResponsePhase(countOf("deleted"), countOf("held"), countOf("failed")),
      responseCountBucket: overviewCountBucket(countOf("deleted")),
      approvalCountBucket: overviewCountBucket(countOf("held")),
      failureCountBucket: overviewCountBucket(countOf("failed"))
    });

    const results = [
      ...deleteOutcomes.filter(
        (entry) =>
          !outcomes.some(
            (outcome) => outcome.environment === entry.environment && outcome.type === entry.type
          )
      ),
      ...outcomes
    ];
    const failed = outcomes.filter((outcome) => outcome.status === "failed");

    if (failed.length > 0) {
      setDeleteOutcomes(results);
      keepSelectedEntries(
        failed.flatMap(({ type, environment, names }) =>
          names.map((name) => ({ type, environment, name }))
        )
      );
      return;
    }

    setDeleteOutcomes([]);
    handlePopUpClose("bulkDeleteEntries");
    resetSelectedEntries();

    const hasFolders = results.some((outcome) => outcome.type === EntryType.FOLDER);
    const hasSecrets = results.some((outcome) => outcome.type === EntryType.SECRET);
    let resourceLabel = "secrets";
    if (hasFolders && hasSecrets) {
      resourceLabel = "secrets and folders";
    } else if (hasFolders) {
      resourceLabel = "folders";
    }
    const hasDirectDelete = results.some((outcome) => outcome.status === "deleted");
    const heldEnvs = [
      ...new Set(
        results
          .filter((outcome) => outcome.status === "held")
          .map((outcome) => envName(outcome.environment))
      )
    ];

    if (heldEnvs.length > 0) {
      createNotification({
        type: "info",
        text: hasDirectDelete
          ? `Some ${resourceLabel} were deleted. An approval request was opened for ${heldEnvs.join(", ")}`
          : `An approval request was opened for the selected ${resourceLabel} in ${heldEnvs.join(", ")}`
      });
    } else {
      createNotification({
        type: "success",
        text: `Successfully deleted selected ${resourceLabel}`
      });
    }
  };

  const areFoldersSelected = Boolean(Object.keys(selectedEntries[EntryType.FOLDER]).length);
  const areRotationsSelected = selectedRotationCount > 0;

  const canMoveSelectedFolders = Object.values(selectedEntries[EntryType.FOLDER]).some(
    (folderRecord) =>
      Object.keys(folderRecord).some(
        (environment) =>
          (visibleEnvs.length !== 1 || visibleEnvs[0].slug === environment) &&
          permission.can(
            ProjectPermissionActions.Delete,
            subject(ProjectPermissionSub.SecretFolders, { environment, secretPath })
          )
      )
  );
  const shouldShowMove =
    (shouldShowDelete && (selectedKeysCount > 0 || selectedRotationCount > 0)) ||
    canMoveSelectedFolders;

  const visibleEnvSlugs = new Set(visibleEnvs.map((env) => env.slug));
  const visibleSelectedSecrets = Object.values(selectedEntries.secret).flatMap((record) =>
    Object.entries(record)
      .filter(([env]) => visibleEnvSlugs.has(env))
      .map(([, secret]) => secret)
  );
  const hasOnlyManagedSecretsToMove =
    !areFoldersSelected &&
    !areRotationsSelected &&
    visibleSelectedSecrets.length > 0 &&
    visibleSelectedSecrets.every((secret) => secret.isRotatedSecret || secret.isHoneyTokenSecret);

  const isMoveDisabled = isHoneyTokenSelected || hasOnlyManagedSecretsToMove;
  let moveDisabledReason = "";
  if (isHoneyTokenSelected) {
    moveDisabledReason = "Moving honey tokens is not supported";
  } else if (hasOnlyManagedSecretsToMove) {
    moveDisabledReason =
      "Rotated secrets are managed by their secret rotation. Move the rotation instead.";
  }

  const isDeleteDisabled = areRotationsSelected || isManagedSecretSelected;
  let deleteDisabledReason = "Rotated or honey token secrets cannot be deleted via multi-select";
  if (areRotationsSelected) {
    deleteDisabledReason =
      "Rotations cannot be deleted from this view. Use the delete action on the rotation row instead.";
  }

  const selectedSecretEntries = Object.values(selectedEntries[EntryType.SECRET]).flatMap((perEnv) =>
    Object.entries(perEnv)
  );
  const hasImportedSecretSelection = Object.entries(selectedEntries[EntryType.SECRET]).some(
    ([secretKey, perEnv]) =>
      Object.keys(perEnv).some((environmentSlug) =>
        isImportedSecretPresentInEnv(environmentSlug, secretKey)
      )
  );
  const hasUnmaterializedSecretSelection = Object.values(selectedEntries[EntryType.SECRET]).some(
    (perEnv) => Object.keys(perEnv).length === 0
  );
  const isCopyDisabled =
    hasImportedSecretSelection ||
    hasUnmaterializedSecretSelection ||
    isHoneyTokenSelected ||
    areRotationsSelected ||
    isManagedSecretSelected;

  let copyDisabledReason = "";
  if (hasImportedSecretSelection) {
    copyDisabledReason =
      "Imported secrets must be materialized as shared secrets before they can be copied";
  } else if (hasUnmaterializedSecretSelection) {
    copyDisabledReason = "Unavailable secrets cannot be copied. Select materialized secrets only";
  } else if (isHoneyTokenSelected) {
    copyDisabledReason = "Honey token secrets cannot be copied";
  } else if (areRotationsSelected || isManagedSecretSelected) {
    copyDisabledReason = "Rotated secrets cannot be copied";
  }

  const copySecretsByEnvironment = selectedSecretEntries.reduce<
    Record<string, CopySecretsSource[]>
  >((secretsByEnvironment, [environmentSlug, secret]) => {
    return {
      ...secretsByEnvironment,
      [environmentSlug]: [
        ...(secretsByEnvironment[environmentSlug] ?? []),
        {
          id: secret.id,
          name: secret.key,
          path: secret.path ?? secretPath,
          isValueHidden: secret.secretValueHidden,
          isRotated: secret.isRotatedSecret,
          isHoneyToken: secret.isHoneyTokenSecret
        }
      ]
    };
  }, {});
  const copyFoldersByEnvironment = Object.values(selectedEntries[EntryType.FOLDER])
    .flatMap(Object.entries)
    .reduce<Record<string, CopySecretsFolder[]>>((byEnvironment, [environment, folder]) => {
      const path = `${secretPath === "/" ? "" : secretPath}/${folder.name}`;
      return { ...byEnvironment, [environment]: [...(byEnvironment[environment] ?? []), { path }] };
    }, {});
  const shouldShowBulkCopy = selectedKeysCount > 0 || selectedFolderCount > 0;
  const isClipboardDisabled =
    selectedSecretEntries.length === 0 ||
    hasUnmaterializedSecretSelection ||
    areFoldersSelected ||
    areRotationsSelected ||
    selectedSecretEntries.some(
      ([environment, secret]) =>
        !secret.idOverride &&
        (secret.secretValueHidden ||
          !hasSecretReadValueOrDescribePermission(
            permission,
            ProjectPermissionSecretActions.ReadValue,
            {
              environment,
              secretPath: secret.path ?? secretPath,
              secretName: secret.key,
              secretTags: (secret.tags ?? []).map((tag) => tag.slug)
            }
          ))
    );

  let clipboardDisabledReason = "You don't have permission to read some of the selected values";
  if (selectedSecretEntries.length === 0)
    clipboardDisabledReason = "Select at least one secret to copy";
  else if (areFoldersSelected)
    clipboardDisabledReason = "Folders can't be copied to the clipboard. Deselect them first.";
  else if (areRotationsSelected)
    clipboardDisabledReason = "Secret rotations can't be copied to the clipboard";
  else if (hasUnmaterializedSecretSelection)
    clipboardDisabledReason =
      "Unavailable secrets cannot be copied. Select materialized secrets only";

  const handleCopyToClipboard = async () => {
    if (isClipboardDisabled || isCopying) return;
    if (
      selectedSecretEntries.some(
        ([, secret]) => !/^[A-Za-z_]/.test(secret.key) || /[^A-Za-z0-9_]/.test(secret.key)
      )
    ) {
      createNotification({
        type: "error",
        title: "Cannot copy secrets as .env",
        text: "Some selected secret names aren’t compatible with .env format. Names must contain only letters, numbers, and underscores, and cannot start with a number. Nothing was copied."
      });
      return;
    }
    setIsCopying(true);
    const flow = {
      action: "copy" as const,
      resourceType: "secret" as const,
      source: "bulk" as const,
      destination: "clipboard" as const,
      countBucket: overviewCountBucket(selectedSecretEntries.length)
    };
    const attempt = telemetry.startFlow(flow);
    try {
      const groups = selectedSecretEntries.reduce<
        Record<string, { environment: string; path: string; secrets: SecretV3RawSanitized[] }>
      >((acc, [environment, secret]) => {
        const path = secret.path ?? secretPath;
        const groupKey = JSON.stringify([environment, path]);
        acc[groupKey] ??= { environment, path, secrets: [] };
        acc[groupKey].secrets.push(secret);
        return acc;
      }, {});
      const lines = await Promise.all(
        Object.values(groups).map(async ({ environment, path, secrets }) => {
          const { secrets: fetchedSecrets } = await fetchDashboardProjectSecretsByKeys({
            projectId,
            environment,
            secretPath: path,
            keys: secrets.map((secret) => secret.key),
            viewSecretValue: true
          });
          const valuesById = new Map(fetchedSecrets.map((secret) => [secret.id, secret]));
          const copiedLines = secrets.map((secret) => {
            const fetchedSecret = valuesById.get(secret.idOverride ?? secret.id);
            if (
              !fetchedSecret ||
              fetchedSecret.secretValueHidden ||
              fetchedSecret.secretValue === undefined
            ) {
              throw new Error("Secret value unavailable");
            }
            const escapedValue = fetchedSecret.secretValue
              .replace(/\\/g, "\\\\")
              .replace(/"/g, '\\"')
              .replace(/\r/g, "\\r")
              .replace(/\n/g, "\\n");
            return `${secret.key}="${escapedValue}"`;
          });
          if (visibleEnvs.length > 1) copiedLines.unshift(`# ${environment}`);
          return copiedLines.join("\n");
        })
      );
      await copyToClipboard(lines.join("\n"));
      attempt.flow({ ...flow, phase: "clipboard-written", provenance: "committed" });
      createNotification({ type: "success", text: "Selected secrets copied to clipboard" });
    } catch {
      attempt.flow({ ...flow, phase: "failed" });
      createNotification({ type: "error", text: "Failed to copy selected secrets to clipboard" });
    } finally {
      setIsCopying(false);
    }
  };

  return (
    <>
      <SelectedActionBar
        selectedCount={selectedCount}
        selectionLabel={selectionLabel}
        onClearSelection={resetSelectedEntries}
        iconOnlyClear
      >
        {selectedKeysCount > 0 && (
          <Tooltip open={isTagActionDisabled ? undefined : false}>
            <TooltipTrigger>
              <Button
                isDisabled={isTagActionDisabled}
                variant="project"
                onClick={() => {
                  telemetry.interaction({
                    action: "bulk-tags",
                    source: "bulk",
                    resourceType: "secret",
                    countBucket: overviewCountBucket(selectedKeysCount)
                  });
                  handlePopUpOpen("bulkTagSecrets");
                }}
                size="xs"
              >
                <TagsIcon />
                Add Tags
              </Button>
            </TooltipTrigger>
            <TooltipContent>Access denied</TooltipContent>
          </Tooltip>
        )}
        {shouldShowMove && (
          <Tooltip open={isMoveDisabled ? undefined : false}>
            <TooltipTrigger>
              <Button
                isDisabled={isMoveDisabled}
                variant="project"
                onClick={() => {
                  telemetry.interaction({
                    action: "bulk-move",
                    source: "bulk",
                    resourceType: "mixed",
                    countBucket: overviewCountBucket(selectedFolderCount + selectedKeysCount)
                  });
                  handlePopUpOpen("bulkMoveSecrets");
                }}
                size="xs"
              >
                <FolderInputIcon />
                Move
              </Button>
            </TooltipTrigger>
            <TooltipContent>{moveDisabledReason}</TooltipContent>
          </Tooltip>
        )}
        {shouldShowBulkCopy && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="project" size="xs" isPending={isCopying} isDisabled={isCopying}>
                <CopyPlus />
                Copy
                <ChevronDownIcon />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="top">
              <Tooltip open={isCopyDisabled ? undefined : false}>
                <TooltipTrigger asChild>
                  <span>
                    <DropdownMenuItem
                      isDisabled={isCopyDisabled}
                      onSelect={() => {
                        if (isCopyDisabled) return;
                        onCopySecrets({
                          origin: "bulk",
                          sourcePath: secretPath,
                          selectedSecretCount: selectedKeysCount,
                          secretsByEnvironment: copySecretsByEnvironment,
                          sourceEnvironmentSlug:
                            visibleEnvs.length === 1 ? visibleEnvs[0].slug : undefined,
                          folderNames: Object.keys(selectedEntries[EntryType.FOLDER]),
                          foldersByEnvironment: copyFoldersByEnvironment
                        });
                      }}
                    >
                      <CopyPlus />
                      Copy to New Source
                    </DropdownMenuItem>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{copyDisabledReason}</TooltipContent>
              </Tooltip>
              <Tooltip open={isClipboardDisabled ? undefined : false}>
                <TooltipTrigger asChild>
                  <span>
                    <DropdownMenuItem
                      isDisabled={isClipboardDisabled}
                      onSelect={handleCopyToClipboard}
                    >
                      <ClipboardIcon />
                      Copy to Clipboard
                    </DropdownMenuItem>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{clipboardDisabledReason}</TooltipContent>
              </Tooltip>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {shouldShowDelete && (
          <Tooltip open={isDeleteDisabled ? undefined : false}>
            <TooltipTrigger>
              <Button
                isDisabled={isDeleteDisabled}
                variant="danger"
                onClick={() => {
                  telemetry.flow({
                    action: "delete",
                    resourceType: "mixed",
                    source: "bulk",
                    phase: "opened"
                  });
                  handlePopUpOpen("bulkDeleteEntries");
                }}
                size="xs"
              >
                <TrashIcon />
                Delete
              </Button>
            </TooltipTrigger>
            <TooltipContent>{deleteDisabledReason}</TooltipContent>
          </Tooltip>
        )}
      </SelectedActionBar>
      <MoveSecretsModal
        isOpen={popUp.bulkMoveSecrets.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("bulkMoveSecrets", isOpen)}
        environments={userAvailableEnvs}
        visibleEnvs={visibleEnvs}
        projectId={projectId}
        projectName={currentProject.name}
        projectSlug={currentProject.slug}
        sourceSecretPath={secretPath}
        secrets={selectedEntries[EntryType.SECRET]}
        rotations={selectedEntries[EntryType.SECRET_ROTATION]}
        folders={selectedEntries[EntryType.FOLDER]}
        onComplete={resetSelectedEntries}
      />
      <BulkTagDialog
        isOpen={popUp.bulkTagSecrets.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("bulkTagSecrets", isOpen)}
        projectId={projectId}
        secretPath={secretPath}
        secrets={selectedEntries[EntryType.SECRET]}
        environments={userAvailableEnvs}
        visibleEnvs={visibleEnvs}
        onComplete={resetSelectedEntries}
      />
      <BulkDeleteDialog
        isOpen={popUp.bulkDeleteEntries.isOpen}
        onOpenChange={(isOpen) => {
          if (!isOpen)
            telemetry.flow({
              action: "delete",
              resourceType: "mixed",
              source: "bulk",
              phase: "canceled"
            });
          if (!isOpen) setDeleteOutcomes([]);
          handlePopUpToggle("bulkDeleteEntries", isOpen);
        }}
        title={getDeleteModalTitle()}
        description={getDeleteModalDescription()}
        subTitle={getDeleteModalSubTitle()}
        onDeleteApproved={handleBulkDelete}
        outcomes={deleteOutcomes}
        projectId={projectId}
        secretPath={secretPath}
        selectedEntries={selectedEntries}
        visibleEnvs={visibleEnvs}
        importedBy={importedBy}
        secretsToDeleteKeys={secretsToDeleteKeys}
        usedBySecretSyncsFiltered={usedBySecretSyncsFiltered}
      />
    </>
  );
};
