import { useMemo, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { TriangleAlertIcon } from "lucide-react";

import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogConfirmationField,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge
} from "@app/components/v3";
import { ProjectSecretsImportedBy, UsedBySecretSyncs } from "@app/hooks/api/dashboard/types";
import { ProjectEnv } from "@app/hooks/api/projects/types";
import {
  fetchApprovalPolicyOfABoard,
  secretApprovalKeys
} from "@app/hooks/api/secretApproval/queries";
import { SecretV3RawSanitized, TSecretFolder } from "@app/hooks/api/types";
import { CollapsibleSecretImports } from "@app/pages/secret-manager/SecretDashboardPage/components/SecretListView/CollapsibleSecretImports";

import { EntryType } from "../../SelectionPanel";
import { BulkSelectionTable } from "../BulkSelectionTable";

const CONFIRMATION_KEYWORD = "delete";

export type BulkDeleteOutcome = {
  environment: string;
  type: EntryType.FOLDER | EntryType.SECRET;
  names: string[];
  status: "deleted" | "held" | "failed";
  message?: string;
};

const STATUS_BADGE = {
  deleted: { label: "Deleted", variant: "success" },
  held: { label: "Approval requested", variant: "warning" },
  failed: { label: "Failed", variant: "danger" }
} as const;

type BulkDeleteDialogProps = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  title: string;
  description: string;
  subTitle?: string;
  onDeleteApproved: () => Promise<void>;
  outcomes: BulkDeleteOutcome[];
  projectId: string;
  secretPath: string;
  selectedEntries: {
    [EntryType.FOLDER]: Record<string, Record<string, TSecretFolder>>;
    [EntryType.SECRET]: Record<string, Record<string, SecretV3RawSanitized>>;
  };
  visibleEnvs: ProjectEnv[];
  importedBy?: ProjectSecretsImportedBy[] | null;
  secretsToDeleteKeys: string[];
  usedBySecretSyncsFiltered: UsedBySecretSyncs[] | null;
};

const BulkDeleteDialogContent = ({
  title,
  description,
  subTitle,
  onDeleteApproved,
  outcomes,
  projectId,
  secretPath,
  selectedEntries,
  visibleEnvs,
  importedBy,
  secretsToDeleteKeys,
  usedBySecretSyncsFiltered
}: Omit<BulkDeleteDialogProps, "isOpen">) => {
  const hasAffectedResources =
    (usedBySecretSyncsFiltered && usedBySecretSyncsFiltered.length > 0) ||
    (importedBy &&
      importedBy.some((element) =>
        element.folders.some(
          (folder) =>
            folder.isImported ||
            (folder.secrets?.some((secret) =>
              secretsToDeleteKeys.includes(secret.referencedSecretKey)
            ) ??
              false)
        )
      ));

  const selectedResources = useMemo(() => {
    const items: { type: "folder" | "secret"; name: string; envSlugs: Set<string> }[] = [];

    Object.entries(selectedEntries.folder).forEach(([name, envRecord]) => {
      items.push({
        type: "folder",
        name,
        envSlugs: new Set(Object.keys(envRecord))
      });
    });

    Object.entries(selectedEntries.secret).forEach(([name, envRecord]) => {
      items.push({
        type: "secret",
        name,
        envSlugs: new Set(Object.keys(envRecord))
      });
    });

    return items;
  }, [selectedEntries]);

  const targetEnvs = visibleEnvs.filter((env) =>
    selectedResources.some((item) => item.type === "secret" && item.envSlugs.has(env.slug))
  );
  const hasFolders = selectedResources.some((item) => item.type === "folder");
  const policies = useQueries({
    queries: targetEnvs.map((env) => ({
      queryKey: secretApprovalKeys.getApprovalPolicyOfABoard(projectId, env.slug, secretPath),
      queryFn: () => fetchApprovalPolicyOfABoard(projectId, env.slug, secretPath)
    }))
  });
  const approvalEnvs = targetEnvs.filter((_, index) => Boolean(policies[index]?.data));
  const approvalNotice = [
    `Secret deletes in ${approvalEnvs.map((env) => env.name).join(", ")} need approval, so a change request is opened instead.`,
    hasFolders && "Folders are deleted right away."
  ]
    .filter(Boolean)
    .join(" ");
  const hasFailed = outcomes.some((outcome) => outcome.status === "failed");
  const envName = (slug: string) => visibleEnvs.find((env) => env.slug === slug)?.name ?? slug;

  return (
    <AlertDialogContent className="max-w-3xl [&>*]:min-w-0">
      <AlertDialogHeader>
        <AlertDialogTitle className="leading-none font-normal">{title}</AlertDialogTitle>
        <AlertDialogDescription className="text-accent">
          {hasFailed
            ? "Some deletes failed. Retry sends only the deletes that failed."
            : description}
        </AlertDialogDescription>
        {!hasFailed && approvalEnvs.length > 0 && (
          <Alert variant="info">
            <AlertDescription>{approvalNotice}</AlertDescription>
          </Alert>
        )}
        {subTitle && (
          <Alert variant="warning">
            <TriangleAlertIcon />
            <AlertDescription>
              <AlertDialogDescription className="text-inherit">{subTitle}</AlertDialogDescription>
            </AlertDescription>
          </Alert>
        )}
      </AlertDialogHeader>

      {outcomes.length > 0 && (
        <ul className="flex flex-col gap-2 text-sm">
          {outcomes.map((outcome) => (
            <li
              key={`${outcome.environment}:${outcome.type}`}
              className="flex items-start justify-between gap-3"
            >
              <div className="min-w-0">
                <p>
                  {envName(outcome.environment)}{" "}
                  <span className="text-muted">
                    {outcome.type === EntryType.FOLDER ? "folders" : "secrets"}
                  </span>
                </p>
                <p className="truncate text-muted">{outcome.names.join(", ")}</p>
                {outcome.message && <p className="text-danger">{outcome.message}</p>}
              </div>
              <Badge variant={STATUS_BADGE[outcome.status].variant} className="shrink-0">
                {STATUS_BADGE[outcome.status].label}
              </Badge>
            </li>
          ))}
        </ul>
      )}

      {!hasFailed && selectedResources.length > 0 && (
        <BulkSelectionTable
          action="delete"
          items={selectedResources}
          environments={visibleEnvs}
          containerClassName={hasAffectedResources ? "max-h-[30vh]" : undefined}
        />
      )}

      {hasAffectedResources && (
        <CollapsibleSecretImports
          importedBy={importedBy || []}
          secretsToDelete={secretsToDeleteKeys}
          usedBySecretSyncs={usedBySecretSyncsFiltered}
        />
      )}

      <AlertDialogConfirmationField inputProps={{ placeholder: "Type delete here" }} />

      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction
          variant="danger"
          onClick={(event) => {
            event.preventDefault();
            onDeleteApproved();
          }}
        >
          {hasFailed ? "Retry" : "Delete"}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  );
};

export const BulkDeleteDialog = ({
  isOpen,
  onOpenChange,
  onDeleteApproved,
  ...props
}: BulkDeleteDialogProps) => {
  const [isDeleting, setIsDeleting] = useState(false);

  const onConfirmDelete = async () => {
    setIsDeleting(true);
    try {
      await onDeleteApproved();
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <AlertDialog
      open={isOpen}
      isPending={isDeleting}
      confirmationValue={CONFIRMATION_KEYWORD}
      onOpenChange={onOpenChange}
    >
      {isOpen && (
        <BulkDeleteDialogContent
          onOpenChange={onOpenChange}
          onDeleteApproved={onConfirmDelete}
          {...props}
        />
      )}
    </AlertDialog>
  );
};
