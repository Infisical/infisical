import { useMemo, useState } from "react";
import { type MongoAbility, subject } from "@casl/ability";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";

import { CrossProjectSecretSharingUpgradeIntent } from "@app/components/license/UpgradeGate/upgrade-intents";
import {
  ProjectPermissionProjectFolderGrantActions,
  type ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import type { TProjectFolderGrant } from "@app/hooks/api/projectFolderGrants/types";
import type { Project } from "@app/hooks/api/projects/types";

import { failed, saved } from "../../../access/toast";
import { AccessRestricted, projectPermission } from "../../../access/ui";
import { useV4Adapter } from "../../../data/adapters";
import { useUpgradeGate } from "../../../license";
import { FolderChips } from "./folder-chips";
import { GrantRevocationImpact } from "./grant-revocation-impact";
import { type ShareSecretsEditData, ShareSecretsSheet } from "./share-secrets-sheet";

const RESTRICTED = "Your role doesn't allow this";
const NOT_IN_PLAN = "Your plan doesn't include cross-project secret sharing";
const DOCS_URL =
  "https://infisical.com/docs/documentation/platform/secret-reference#cross-project-secret-sharing";

type ProjectGroup = {
  targetProjectId: string;
  targetProjectName: string;
  totalSecrets: number;
  grants: TProjectFolderGrant[];
};

const groupGrantsByProject = (grants: TProjectFolderGrant[]): ProjectGroup[] => {
  const byProject = new Map<string, TProjectFolderGrant[]>();
  grants.forEach((grant) => {
    byProject.set(grant.targetProjectId, [...(byProject.get(grant.targetProjectId) ?? []), grant]);
  });
  return Array.from(byProject.entries())
    .map(([targetProjectId, projectGrants]) => ({
      targetProjectId,
      targetProjectName: projectGrants[0].targetProjectName,
      totalSecrets: projectGrants.reduce((sum, grant) => sum + grant.secretCount, 0),
      grants: [...projectGrants].sort(
        (a, b) =>
          a.environmentName.localeCompare(b.environmentName) ||
          a.secretPath.localeCompare(b.secretPath)
      )
    }))
    .sort((a, b) => a.targetProjectName.localeCompare(b.targetProjectName));
};

const RevokeProjectDialog = ({
  group,
  sourceProjectId,
  onClose
}: {
  group: ProjectGroup | null;
  sourceProjectId: string;
  onClose: () => void;
}) => {
  const policies = useV4Adapter("secretPolicies");
  const revokeGrants = policies.useRevokeFolderGrants();
  const grants = group?.grants ?? [];
  const usage = policies.useFolderGrantsUsage(
    grants.map((grant) => grant.id),
    sourceProjectId,
    { enabled: Boolean(group) }
  );
  const [pending, setPending] = useState(false);
  return (
    <AlertDialog open={Boolean(group)} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent tone="danger" confirmText="remove" pending={pending}>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {group?.targetProjectName}&apos;s access?</AlertDialogTitle>
          <AlertDialogDescription>
            It loses access to all {grants.length} shared{" "}
            {grants.length === 1 ? "folder" : "folders"}. This can&apos;t be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <GrantRevocationImpact
          usage={usage}
          targetProjectName={group?.targetProjectName}
          folderCount={grants.length}
        />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={usage.isChecking}
            onClick={async (event) => {
              event.preventDefault();
              if (!grants.length) return;
              setPending(true);
              try {
                await revokeGrants.mutateAsync({ grants, sourceProjectId });
                saved("All grants removed");
                onClose();
              } catch (error) {
                failed("Could not remove access", error);
              } finally {
                setPending(false);
              }
            }}
          >
            Remove access
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

const folderLabel = (grant: TProjectFolderGrant) => `${grant.environmentName} ${grant.secretPath}`;

const columns: DataTableColumn<ProjectGroup>[] = [
  {
    id: "project",
    header: "Project",
    width: 220,
    primary: true,
    text: (group) => group.targetProjectName,
    render: (group) => group.targetProjectName
  },
  {
    id: "folders",
    header: "Shared folders",
    grow: true,
    text: (group) => group.grants.map(folderLabel).join(", "),
    render: (group) => <FolderChips grants={group.grants} />
  },
  {
    id: "secrets",
    header: "Secrets shared",
    width: 130,
    align: "end",
    render: (group) => group.totalSecrets
  }
];

export const CrossProjectSharingSection = ({
  project,
  permission,
  inPlan
}: {
  project: Project;
  permission: MongoAbility<ProjectPermissionSet>;
  inPlan: boolean;
}) => {
  const policies = useV4Adapter("secretPolicies");
  const can = (action: ProjectPermissionProjectFolderGrantActions) =>
    permission.can(action, ProjectPermissionSub.ProjectFolderGrant);
  const canFor =
    (action: ProjectPermissionProjectFolderGrantActions) =>
    (environment: string, secretPath: string) =>
      permission.can(
        action,
        subject(ProjectPermissionSub.ProjectFolderGrant, { environment, secretPath })
      );
  const canCreateGrant = canFor(ProjectPermissionProjectFolderGrantActions.CreateGrant);
  const canRevokeGrant = canFor(ProjectPermissionProjectFolderGrantActions.RevokeGrant);
  const canEditGrants =
    can(ProjectPermissionProjectFolderGrantActions.CreateGrant) &&
    can(ProjectPermissionProjectFolderGrantActions.RevokeGrant);
  const canCreateAnyGrant = permission
    .rulesFor(
      ProjectPermissionProjectFolderGrantActions.CreateGrant,
      ProjectPermissionSub.ProjectFolderGrant
    )
    .some((rule) => !rule.inverted);
  const canReadGrants = can(ProjectPermissionProjectFolderGrantActions.ReadGrant);
  const { data: grants, isPending } = policies.useFolderGrants(project.id, {
    enabled: canReadGrants
  });
  const projectGroups = useMemo(() => groupGrantsByProject(grants ?? []), [grants]);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [editData, setEditData] = useState<ShareSecretsEditData | null>(null);
  const [revoking, setRevoking] = useState<ProjectGroup | null>(null);
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();

  const editBlocked = (group: ProjectGroup) => {
    if (!inPlan) return NOT_IN_PLAN;
    if (
      canEditGrants ||
      group.grants.some((grant) => canRevokeGrant(grant.environmentSlug, grant.secretPath))
    )
      return undefined;
    return RESTRICTED;
  };
  const revokeBlocked = (group: ProjectGroup) =>
    group.grants.every((grant) => canRevokeGrant(grant.environmentSlug, grant.secretPath))
      ? undefined
      : RESTRICTED;

  return (
    <>
      <Card
        variant="framed"
        flush
        title="Cross-project secret sharing"
        badges={<DocumentationLink href={DOCS_URL} subject="cross-project secret sharing" />}
        hint="Gives other projects read access to folders here, to import or reference inline."
        action={
          <Button
            variant="accent"
            icon="plus"
            disabledReason={canCreateAnyGrant ? undefined : RESTRICTED}
            onClick={() => {
              if (!inPlan) {
                openUpgradeGate({
                  intent: CrossProjectSecretSharingUpgradeIntent,
                  paywallKey: "project.cross-project-sharing"
                });
                return;
              }
              setEditData(null);
              setSheetOpen(true);
            }}
          >
            Share secrets
          </Button>
        }
      >
        {canReadGrants ? (
          <DataTable
            label="Projects with access"
            rows={projectGroups}
            columns={columns}
            loading={isPending}
            getRowId={(group) => group.targetProjectId}
            rowLabel={(group) => group.targetProjectName}
            rowActions={{
              renderMenu: (group) => {
                const edit = editBlocked(group);
                const revoke = revokeBlocked(group);
                return (
                  <>
                    <DropdownMenuItem
                      disabledReason={edit}

                      onSelect={() => {
                        setEditData({
                          targetProjectId: group.targetProjectId,
                          targetProjectName: group.targetProjectName,
                          grants: group.grants
                        });
                        setSheetOpen(true);
                      }}
                    >
                      <Icon name="pencil" />
                      Edit shared folders
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      disabledReason={revoke}

                      onSelect={() => setRevoking(group)}
                    >
                      <Icon name="trash" />
                      Remove access
                    </DropdownMenuItem>
                  </>
                );
              }
            }}
            empty={
              <EmptyState
                size="sm"
                title="No projects have access yet"
                description="Share secrets to give another project read access."
              />
            }
          />
        ) : (
          <AccessRestricted
            missing={[
              projectPermission(
                ProjectPermissionProjectFolderGrantActions.ReadGrant,
                ProjectPermissionSub.ProjectFolderGrant
              )
            ]}
          />
        )}
      </Card>
      <ShareSecretsSheet
        project={project}
        open={sheetOpen}
        onOpenChange={(open) => {
          setSheetOpen(open);
          if (!open) setEditData(null);
        }}
        editData={editData}
        existingGrants={grants ?? []}
        canCreateGrant={canCreateGrant}
        canRevokeGrant={canRevokeGrant}
      />
      <RevokeProjectDialog
        group={revoking}
        sourceProjectId={project.id}
        onClose={() => setRevoking(null)}
      />
      {upgradeGate}
    </>
  );
};
