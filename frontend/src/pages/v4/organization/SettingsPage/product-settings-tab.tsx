import { useState } from "react";
import { Alert, AlertDescription } from "@infisical/cipher/ui/alert";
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
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { PageHeader } from "@infisical/cipher/ui/page-header";

import {
  OrgPermissionProjectTemplateActions,
  OrgPermissionCertManagerActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import type {
  TCertManagerLegacyInstance,
  TExportCertManagerProjectResult
} from "@app/hooks/api/certManagerInstance";
import { ProjectType } from "@app/hooks/api/projects/types";

import { useOrgId, useOrgPermission } from "../../access/permissions";
import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { orgHref } from "../../links";
import { SecretScanningLegacyProjects } from "../../secret-scanning/components/legacy-projects";
import { productOf } from "../../shell/navigation";
import { useOrgPageScope } from "../../shell/page-scope";

const TEMPLATE_PRODUCTS = [ProjectType.SecretManager, ProjectType.KMS];

const templatesHref = (orgId: string, type: ProjectType) =>
  type === ProjectType.SecretManager
    ? orgHref(orgId, "/projects/secret-management/product-settings")
    : orgHref(orgId, `/projects/product-settings/${productOf(type).slug}`);

const plural = (count: number, singular: string, pluralForm: string) =>
  `${count} ${count === 1 ? singular : pluralForm}`;

const ExportDialog = ({
  source,
  active,
  onClose
}: {
  source?: TCertManagerLegacyInstance;
  active?: TCertManagerLegacyInstance;
  onClose: () => void;
}) => {
  const exportProject = useV4Adapter("orgSettings").useExportCertManagerProject();
  const [result, setResult] = useState<TExportCertManagerProjectResult>();
  const [pending, setPending] = useState(false);
  const close = () => {
    setResult(undefined);
    onClose();
  };
  const renamed =
    result &&
    result.renamedCertificateAuthorities.length +
      result.renamedCertificatePolicies.length +
      result.renamedCertificateProfiles.length >
      0;
  return (
    <Dialog
      open={Boolean(source)}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent pending={pending}>
        <DialogHeader>
          <DialogTitle>
            {result ? "Export complete" : "Export Certificate Management project"}
          </DialogTitle>
          <DialogDescription>
            {result &&
              `${plural(result.exportedCertificateAuthorities, "certificate authority", "certificate authorities")}, ${plural(result.exportedCertificatePolicies, "policy", "policies")}, and ${plural(result.exportedCertificateProfiles, "profile", "profiles")} from ${source?.name ?? ""} were exported to ${active?.name ?? ""}.${renamed ? " Some resources had name conflicts and were renamed automatically." : ""}`}
            {!result &&
              (active
                ? `All certificate authorities, policies, and profiles from ${source?.name ?? ""} will be copied into ${active.name}.`
                : "No active Certificate Management project is set for this organization. An organization admin must choose one before exporting.")}
          </DialogDescription>
        </DialogHeader>
        {!result && (
          <Alert tone="info">
            <AlertDescription>
              External certificate authorities and related profiles are not included in this export
              and will be skipped.
            </AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          {result ? (
            <Button variant="outline" onClick={close}>
              Close
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                disabledReason={pending ? "Wait for the export to finish" : undefined}
                onClick={close}
              >
                Cancel
              </Button>
              <Button
                loading={pending}
                disabledReason={
                  active && source?.id !== active.id ? undefined : "Set an active project first"
                }
                onClick={async () => {
                  if (!source) return;
                  setPending(true);
                  try {
                    const next = await exportProject.mutateAsync({ sourceProjectId: source.id });
                    setResult(next);
                    saved(
                      `Exported ${next.exportedCertificateAuthorities} CAs, ${next.exportedCertificatePolicies} policies and ${next.exportedCertificateProfiles} profiles`
                    );
                  } catch (error) {
                    failed("Failed to export project", error);
                  } finally {
                    setPending(false);
                  }
                }}
              >
                Export to active project
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

const CertManagerInstances = () => {
  const orgId = useOrgId();
  const { permission } = useOrgPermission();
  const adapter = useV4Adapter("orgSettings");
  const { data: state } = useV4Adapter("certificates").useInstanceState(orgId);
  const { data } = adapter.useCertManagerLegacyInstances(orgId);
  const setActive = adapter.useSetCertManagerActiveProject();
  const deleteProject = adapter.useDeleteCertManagerProject();
  const [activating, setActivating] = useState<TCertManagerLegacyInstance>();
  const [deleting, setDeleting] = useState<TCertManagerLegacyInstance>();
  const [exporting, setExporting] = useState<TCertManagerLegacyInstance>();
  const [pending, setPending] = useState(false);
  const canManage = permission.can(
    OrgPermissionCertManagerActions.ManageInstance,
    OrgPermissionSubjects.CertManager
  );
  const instances = data?.instances ?? [];
  if (instances.length <= 1) return null;
  const active = instances.find((entry) => entry.isActive);

  const run = async (action: () => Promise<unknown>, success: string, failure: string) => {
    setPending(true);
    try {
      await action();
      saved(success);
      return true;
    } catch (error) {
      failed(failure, error);
      return false;
    } finally {
      setPending(false);
    }
  };

  const columns: DataTableColumn<TCertManagerLegacyInstance>[] = [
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
      render: (row) => (row.isActive ? <Badge tone="ok">Active</Badge> : false)
    }
  ];

  return (
    <>
      <Card variant="framed" title="Certificate Management" flush>
        {state?.isMultiInstance && (
          <Alert band tone="warn">
            <AlertDescription>
              Your organization has multiple Certificate Management projects. Only one project per
              organization is supported going forward, so choose your active project and remove the
              others once migrated.{" "}
              <a
                href="https://infisical.com/docs/documentation/platform/pki/migration"
                target="_blank"
                rel="noopener noreferrer"
              >
                Read the migration guide
              </a>
            </AlertDescription>
          </Alert>
        )}
        <DataTable
          label="Certificate Management projects"
          headerGround={state?.isMultiInstance ? "paper" : undefined}
          rows={instances}
          columns={columns}
          getRowId={(row) => row.id}
          rowLabel={(row) => row.name}
          rowActions={{
            menuDisabledReason: (row) => {
              if (!canManage) return "Your role doesn't allow this";
              return row.isActive ? "This is the active project" : undefined;
            },
            renderMenu: (row) => (
              <>
                <DropdownMenuItem onSelect={() => setExporting(row)}>
                  <Icon name="upload" />
                  Export to active project
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setActivating(row)}>
                  <Icon name="flag" />
                  Set as active
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(row)}>
                  <Icon name="trash" />
                  Delete project
                </DropdownMenuItem>
              </>
            )
          }}
        />
      </Card>
      <Dialog open={Boolean(activating)} onOpenChange={(open) => !open && setActivating(undefined)}>
        <DialogContent pending={pending}>
          <DialogHeader>
            <DialogTitle>Make {activating?.name} the active project?</DialogTitle>
            <DialogDescription>
              All members and integrations resolve to this project going forward.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              disabledReason={pending ? "Wait for the switch to finish" : undefined}
              onClick={() => setActivating(undefined)}
            >
              Cancel
            </Button>
            <Button
              loading={pending}
              onClick={async () => {
                if (!activating) return;
                const ok = await run(
                  () => setActive.mutateAsync(activating.id),
                  `${activating.name} is now the active Certificate Management project`,
                  "Failed to switch active project"
                );
                if (ok) setActivating(undefined);
              }}
            >
              Confirm change
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => !open && setDeleting(undefined)}
      >
        <AlertDialogContent tone="danger" confirmText={deleting?.slug} pending={pending}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently deletes the project, including its certificates, profiles,
              applications and approval policies. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async (event) => {
                event.preventDefault();
                if (!deleting) return;
                const ok = await run(
                  () => deleteProject.mutateAsync({ projectId: deleting.id }),
                  `${deleting.name} has been deleted`,
                  "Failed to delete project"
                );
                if (ok) setDeleting(undefined);
              }}
            >
              Delete project
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <ExportDialog source={exporting} active={active} onClose={() => setExporting(undefined)} />
    </>
  );
};

const ProjectTemplates = () => {
  const orgId = useOrgId();
  return (
    <Card
      title="Project templates"
      footer={
        <Inline gap={8}>
          {TEMPLATE_PRODUCTS.map((type) => (
            <Button key={type} variant="outline" asChild>
              <a href={templatesHref(orgId, type)}>{productOf(type).label}</a>
            </Button>
          ))}
        </Inline>
      }
      description="Project templates are managed in each product's settings."
    />
  );
};

export const ProductSettingsTab = () => {
  const scope = useOrgPageScope();
  const { permission } = useOrgPermission();
  return (
    <Stack gap={24}>
      <PageHeader scope={scope} title="Products" />
      {permission.can(
        OrgPermissionProjectTemplateActions.Read,
        OrgPermissionSubjects.ProjectTemplates
      ) && <ProjectTemplates />}
      <CertManagerInstances />
      <SecretScanningLegacyProjects title="Secret Scanning" />
    </Stack>
  );
};
