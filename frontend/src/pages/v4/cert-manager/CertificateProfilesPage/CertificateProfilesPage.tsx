import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Stack } from "@infisical/cipher/ui/layout";
import { Loader } from "@infisical/cipher/ui/loader";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { CellLink, RowLink } from "@infisical/cipher/ui/row-link";
import { useParams } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { IssuerType, type TCertificateProfile } from "@app/hooks/api/certificateProfiles/types";
import { canManagePkiAccess, resolvePkiRowGate } from "@app/hooks/api/pkiResourceAccess/gates";
import { PkiResourceType } from "@app/hooks/api/pkiResourceAccess/types";

import { useProjectPermission } from "../../access/permissions";
import { saved } from "../../access/toast";
import { AccessRestricted, Muted, projectPermission, RESTRICTED } from "../../access/ui";
import { copyText } from "../../clipboard";
import { usePageSize } from "../../components/use-page-size";
import { useV4Adapter } from "../../data/adapters";
import { orgHref, useGo, v4Path } from "../../links";
import { CertManagerNotSetUp, useCertManagerProjectId } from "../components/certificate";
import { DeleteProfileDialog } from "../components/delete-dialogs";
import { PROFILE_DOCS } from "../components/policy-model";
import { CertificateProfileSheet } from "../components/profile-sheet";
import {
  PkiResourceAccessSheetModal,
  PkiResourceRoleCell
} from "../components/resource-access-card";

const routeId = v4Path("/organizations/$orgId/cert-manager/certificate-profiles/");

type Editing = { profile?: TCertificateProfile; mode: "create" | "edit" | "clone" };

const PolicyCell = ({ orgId, policyId }: { orgId: string; policyId: string }) => {
  const go = useGo();
  const { data: policy } = useV4Adapter("pkiPolicies").usePolicy({ policyId });
  return (
    <CellLink link={go.link(orgHref(orgId, `/cert-manager/certificate-policies/${policyId}`))}>
      {policy?.name ?? policyId}
    </CellLink>
  );
};

const ProfileList = ({ orgId, projectId }: { orgId: string; projectId: string }) => {
  const go = useGo();
  const { permission } = useProjectPermission(projectId);
  const pki = useV4Adapter("pkiPolicies");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize, showPagination] = usePageSize("pkiCertificateProfilesTable", 20);
  const [editing, setEditing] = useState<Editing>();
  const [deleting, setDeleting] = useState<TCertificateProfile>();
  const [managingAccess, setManagingAccess] = useState<TCertificateProfile>();
  const { data, isPending, error } = pki.useProfiles({
    limit: pageSize,
    offset: (page - 1) * pageSize,
    includeConfigs: true
  });
  const {
    data: myRoles,
    isPending: isLoadingRoles,
    error: rolesError
  } = pki.useMyResourceRoles(PkiResourceType.CertificateProfile);
  const { data: authorities = [] } = useV4Adapter("certificates").useCertificateAuthorities();
  const rows = data?.certificateProfiles ?? [];
  const total = data?.totalCount ?? 0;
  const canCreate = permission.can(
    ProjectPermissionCertificateProfileActions.Create,
    ProjectPermissionSub.CertificateProfiles
  );
  const issuerName = (profile: TCertificateProfile) => {
    if (profile.issuerType === IssuerType.SELF_SIGNED) return "Self-signed";
    return (
      authorities.find((ca) => ca.id === profile.caId)?.name ??
      profile.certificateAuthority?.name ??
      profile.caId ??
      ""
    );
  };

  const columns: DataTableColumn<TCertificateProfile>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      text: (profile) => profile.slug,
      secondary: (profile) => profile.description || undefined,
      render: (profile) => (
        <RowLink link={go.link(orgHref(orgId, `/cert-manager/certificate-profiles/${profile.id}`))}>
          {profile.slug}
        </RowLink>
      )
    },
    {
      id: "issuer",
      header: "Issuing CA",
      width: 240,
      text: issuerName,
      render: (profile) =>
        profile.issuerType === IssuerType.SELF_SIGNED ? (
          <Muted>Self-signed</Muted>
        ) : (
          issuerName(profile)
        )
    },
    {
      id: "policy",
      header: "Certificate policy",
      width: 240,
      render: (profile) => <PolicyCell orgId={orgId} policyId={profile.certificatePolicyId} />
    },
    {
      id: "access",
      header: "Access",
      width: 160,
      align: "end",
      render: (profile) => (
        <PkiResourceRoleCell
          resourceType={PkiResourceType.CertificateProfile}
          resourceId={profile.id}
          role={myRoles?.rolesByResourceId[profile.id]}
          isProjectAdmin={Boolean(myRoles?.isProjectAdmin)}
          isLoading={isLoadingRoles}
          isError={Boolean(rolesError) || (!isLoadingRoles && !myRoles)}
        />
      )
    }
  ];

  const empty = error ? (
    <EmptyState
      ghost={false}
      size="sm"
      icon="alert-c"
      title="Couldn't load certificate profiles"
      description={error instanceof Error ? error.message : undefined}
    />
  ) : (
    <EmptyState
      size="sm"
      icon="file-badge"
      title="No certificate profiles yet"
      description="Create a profile to start issuing certificates for an application."
      actions={
        canCreate ? (
          <Button variant="outline" icon="plus" onClick={() => setEditing({ mode: "create" })}>
            Create profile
          </Button>
        ) : undefined
      }
    />
  );

  return (
    <Stack gap={24}>
      <PageHeader
        title="Certificate profiles"
        description="Each profile pairs a policy with a certificate authority or self-signing, much like a certificate template in AD CS."
        badges={<DocumentationLink href={PROFILE_DOCS} subject="Certificate profiles" />}
        actions={
          <Button
            variant="accent"
            icon="plus"
            disabledReason={canCreate ? undefined : RESTRICTED}
            onClick={() => setEditing({ mode: "create" })}
          >
            Create profile
          </Button>
        }
      />
      <DataTable
        label="Certificate profiles"
        rows={rows}
        columns={columns}
        loading={isPending && !error}
        getRowId={(profile) => profile.id}
        rowLabel={(profile) => profile.slug}
        empty={empty}
        persistentStatus={total ? `${total} ${total === 1 ? "profile" : "profiles"}` : undefined}
        rowActions={{
          renderMenu: (profile) => {
            const role = myRoles?.rolesByResourceId[profile.id];
            const isProjectAdmin = Boolean(myRoles?.isProjectAdmin);
            const { editReason: editBlocked, deleteReason: deleteBlocked } = resolvePkiRowGate({
              resourceType: PkiResourceType.CertificateProfile,
              role,
              isProjectAdmin,
              isLoading: isLoadingRoles,
              isError: Boolean(rolesError),
              hasData: Boolean(myRoles)
            });
            return (
              <>
                <DropdownMenuItem onSelect={() => setManagingAccess(profile)}>
                  <Icon name="users" />
                  {canManagePkiAccess({ role, isProjectAdmin }) ? "Manage access" : "View access"}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={async () => {
                    if (await copyText(profile.id)) saved("Profile ID copied");
                  }}
                >
                  <Icon name="copy" />
                  Copy profile ID
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabledReason={editBlocked}
                  onSelect={() => setEditing({ profile, mode: "edit" })}
                >
                  <Icon name="pencil" />
                  Edit profile
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabledReason={canCreate ? undefined : RESTRICTED}
                  onSelect={() => setEditing({ profile, mode: "clone" })}
                >
                  <Icon name="plus" />
                  Clone profile
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  disabledReason={deleteBlocked}
                  onSelect={() => setDeleting(profile)}
                >
                  <Icon name="trash" />
                  Delete profile
                </DropdownMenuItem>
              </>
            );
          }
        }}
        pagination={
          showPagination(total) ? (
            <Pagination
              label="Certificate profile pages"
              variant="compact"
              page={page}
              onPageChange={setPage}
              total={total}
              pageSize={pageSize}
              pageSizeOptions={[20, 50, 100]}
              onPageSizeChange={(next) => {
                setPageSize(next);
                setPage(1);
              }}
            />
          ) : undefined
        }
      />
      {editing && (
        <CertificateProfileSheet
          projectId={projectId}
          profile={editing.profile}
          mode={editing.mode}
          onClose={() => setEditing(undefined)}
        />
      )}
      <DeleteProfileDialog
        profile={deleting}
        onClose={() => setDeleting(undefined)}
        onDeleted={() => {
          if (rows.length === 1 && page > 1) setPage(page - 1);
        }}
      />
      {managingAccess && (
        <PkiResourceAccessSheetModal
          open
          onOpenChange={(open) => !open && setManagingAccess(undefined)}
          orgId={orgId}
          resourceType={PkiResourceType.CertificateProfile}
          resourceId={managingAccess.id}
          resourceName={managingAccess.slug}
        />
      )}
    </Stack>
  );
};

const Page = () => {
  const { orgId } = useParams({ from: routeId });
  const { projectId, isPending: isResolving } = useCertManagerProjectId(orgId);
  const { permission, isPending: isCheckingAccess } = useProjectPermission(projectId ?? "");
  if (isResolving || (projectId && isCheckingAccess))
    return <Loader size="page" label="Loading certificate profiles" />;
  if (!projectId) return <CertManagerNotSetUp orgId={orgId} />;
  if (
    !permission.can(
      ProjectPermissionCertificateProfileActions.Read,
      ProjectPermissionSub.CertificateProfiles
    )
  )
    return (
      <AccessRestricted
        missing={[
          projectPermission(
            ProjectPermissionCertificateProfileActions.Read,
            ProjectPermissionSub.CertificateProfiles
          )
        ]}
      />
    );
  return <ProfileList orgId={orgId} projectId={projectId} />;
};

export const CertificateProfilesPage = () => (
  <>
    <PageTitle title="Certificate profiles" />
    <Page />
  </>
);
