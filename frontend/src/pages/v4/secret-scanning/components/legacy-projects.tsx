import { useState } from "react";
import { Alert, AlertDescription } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Card } from "@infisical/cipher/ui/card";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";

import {
  OrgPermissionAdminConsoleAction,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import type { TSecretScanningInstanceProject } from "@app/hooks/api/secretScanningV2/queries";

import { useOrgId, useOrgPermission } from "../../access/permissions";
import { failed } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { orgHref, useGo } from "../../links";

export const SecretScanningLegacyProjects = ({ title }: { title: string }) => {
  const orgId = useOrgId();
  const go = useGo();
  const { permission } = useOrgPermission();
  const { data: state } = useV4Adapter("secretScanning").useInstanceState(orgId);
  const projects = useV4Adapter("projects");
  const { data: userProjects = [] } = projects.useUserProjects();
  const adminAccess = projects.useOrgAdminAccessProject();
  const [opening, setOpening] = useState<string>();
  const isOrgAdmin = permission.can(
    OrgPermissionAdminConsoleAction.AccessAllProjects,
    OrgPermissionSubjects.AdminConsole
  );
  const instances = state?.projects ?? [];
  if (instances.length <= 1) return null;
  const isMember = (projectId: string) => userProjects.some((entry) => entry.id === projectId);
  const href = (projectId: string) =>
    orgHref(orgId, `/projects/secret-scanning/${projectId}/data-sources`);

  const open = async (project: TSecretScanningInstanceProject) => {
    if (!isMember(project.id)) {
      setOpening(project.id);
      try {
        await adminAccess.mutateAsync({ projectId: project.id });
      } catch (error) {
        failed(`Failed to open ${project.name}`, error);
        return;
      } finally {
        setOpening(undefined);
      }
    }
    go(href(project.id));
  };

  const columns: DataTableColumn<TSecretScanningInstanceProject>[] = [
    {
      id: "project",
      header: "Project",
      primary: true,
      text: (row) => row.name,
      secondary: (row) => row.slug
    },
    {
      id: "status",
      header: "Status",
      width: 120,
      render: (row) => (row.id === state?.activeProjectId ? <Badge tone="ok">Active</Badge> : false)
    }
  ];

  return (
    <Card variant="framed" title={title} flush>
      <Alert band tone="warn">
        <AlertDescription>
          Secret Scanning no longer uses projects. Opening Secret Scanning takes everyone to the
          most recently created project below. The earlier ones stay available from their links.
        </AlertDescription>
      </Alert>
      <DataTable
        label="Secret Scanning projects"
        headerGround="paper"
        rows={instances}
        columns={columns}
        getRowId={(row) => row.id}
        rowLabel={(row) => row.name}
        rowActions={{
          inline: [
            {
              label: (row) => (opening === row.id ? `Opening ${row.name}` : `Open ${row.name}`),
              icon: "external",
              onSelect: (row) => open(row),
              disabledReason: (row) =>
                isMember(row.id) || isOrgAdmin ? undefined : "You are not a member of this project"
            }
          ]
        }}
      />
    </Card>
  );
};
