import { useState } from "react";
import { FilterBar } from "@infisical/cipher/patterns/filter-bar";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { Meta } from "@infisical/cipher/ui/text";
import { Tooltip, TooltipProvider, TooltipText } from "@infisical/cipher/ui/tooltip";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  canManageAgentVaultGrants,
  canManageAgentVaultSkills
} from "@app/helpers/agentVaultPermissions";
import { allResourcesSearch, isAllResourcesView } from "@app/helpers/agentVaultResourceView";
import { AgentVaultGrantTargetType } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultSkill } from "@app/hooks/api/agentVault/types";
import { useAgentVaultCreateIntent } from "@app/hooks/useAgentVaultCreateIntent";
import { useAgentVaultSheetState } from "@app/hooks/useAgentVaultSheetState";
import { useDebounce } from "@app/hooks/useDebounce";
import { useResetPageHelper } from "@app/hooks/useResetPageHelper";

import { useProjectPermission } from "../../access/permissions";
import { failed } from "../../access/toast";
import { AccessRestricted, projectPermission } from "../../access/ui";
import { usePageSize } from "../../components/use-page-size";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { PageLoader } from "../../shell/project-gate";
import { AgentVaultDocs } from "../resources/agent-vault-utils";
import { ManageAccessSheet, type TManageAccessTarget } from "../resources/manage-access-sheet";
import { DateCell, descriptionLine } from "../resources/shared";
import { downloadSkillVersion } from "../resources/skill-download";
import { CreateSkillDialog, DeleteSkillDialog, SkillSheet } from "../resources/skills";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/skills");
const detailRoute = v4Path(
  "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/$accessBundleId"
);
const TABLE = "agentVaultSkillsTable";
const BUNDLES_SHOWN = 2;

const Bundles = ({ skill, fromAllView }: { skill: TAgentVaultSkill; fromAllView: boolean }) => {
  const { orgId, projectId } = useParams({ from: route });
  const { accessBundles: bundles } = skill;
  // The all-resources view describes the skill, not the viewer, so it leaves out the viewer's own grant.
  const isGranted = skill.isGranted && !fromAllView;
  // Not "unused": a skill in no bundle can still be granted to members directly.
  if (!bundles.length && !isGranted) return <Meta>None</Meta>;
  // The caller's own grant on the skill comes first and takes one of the shown places.
  const bundlesShown = isGranted ? BUNDLES_SHOWN - 1 : BUNDLES_SHOWN;
  const hidden = bundles.slice(bundlesShown);
  return (
    <Inline gap={4} align="center" wrap={false}>
      {isGranted && (
        <TooltipText content="Granted on its own, to you or a group you're in, without an access bundle">
          <Badge tone="soft">Direct grant</Badge>
        </TooltipText>
      )}
      {bundles.slice(0, bundlesShown).map((bundle) => (
        <Badge key={bundle.id} tone="outline" asChild>
          <Link
            to={detailRoute}
            params={{ orgId, projectId, accessBundleId: bundle.id }}
            search={fromAllView ? allResourcesSearch : undefined}
            onClick={(event) => event.stopPropagation()}
          >
            {bundle.name}
          </Link>
        </Badge>
      ))}
      {hidden.length > 0 && (
        <Tooltip content={hidden.map((bundle) => bundle.name).join(", ")}>
          <Meta tabIndex={0}>+{hidden.length}</Meta>
        </Tooltip>
      )}
    </Inline>
  );
};

const Skills = ({ projectId, isAll }: { projectId: string; isAll: boolean }) => {
  const resources = useV4Adapter("agentVaultResources");
  const { permission } = useProjectPermission(projectId);
  const can = (action: ProjectPermissionAgentVaultSkillActions) =>
    permission.can(action, ProjectPermissionSub.AgentVaultSkills);
  const canCreate = can(ProjectPermissionAgentVaultSkillActions.Create);
  const canEdit = can(ProjectPermissionAgentVaultSkillActions.Edit);
  const canDelete = can(ProjectPermissionAgentVaultSkillActions.Delete);
  const canManageGrants = canManageAgentVaultGrants(permission);
  const { id: skillId, openSheet, closeSheet } = useAgentVaultSheetState("skillId");
  const navigate = useNavigate({ from: route });
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize(TABLE, 20);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<TAgentVaultSkill>();
  const [managing, setManaging] = useState<TManageAccessTarget>();
  useAgentVaultCreateIntent(() => setCreating(true), canCreate);
  const searchTerm = debouncedSearch.trim();

  const fetchVersion = resources.useFetchSkillVersion(projectId);
  const downloadSkill = async (skill: TAgentVaultSkill) => {
    try {
      const version = await fetchVersion.mutateAsync({
        skillId: skill.id,
        version: skill.latestVersion
      });
      downloadSkillVersion(skill.name, version);
    } catch (error) {
      failed(`Couldn't download ${skill.name}`, error);
    }
  };

  const { data, isPending } = resources.useSkills(projectId, {
    search: searchTerm || undefined,
    granted: isAll ? undefined : true,
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const skills = data?.skills ?? [];
  const totalCount = data?.totalCount ?? 0;
  useResetPageHelper({ totalCount, offset: (page - 1) * perPage, setPage });

  const columns: DataTableColumn<TAgentVaultSkill>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      minWidth: 240,
      text: (skill) => skill.name,
      render: (skill) => (
        <Button
          variant="link"
          underline="hover"
          title={skill.name}
          onClick={() => openSheet(skill.id)}
        >
          {skill.name}
        </Button>
      ),
      secondary: (skill) => descriptionLine(skill.description)
    },
    {
      id: "accessBundles",
      header: isAll ? "Access bundles" : "Access",
      width: 224,
      render: (skill) => <Bundles skill={skill} fromAllView={isAll} />
    },
    {
      id: "version",
      header: "Version",
      width: 88,
      render: (skill) => <Meta>v{skill.latestVersion}</Meta>
    },
    {
      id: "updated",
      header: "Updated",
      width: 128,
      render: (skill) => <DateCell value={skill.updatedAt} />
    }
  ];

  const rowActions: DataTableRowActions<TAgentVaultSkill> = {
    menuLabel: "Skill options",
    inline: [
      {
        label: "View skill",
        icon: "eye",
        onSelect: (skill) => openSheet(skill.id)
      }
    ],
    renderMenu: (skill) => (
      <>
        <DropdownMenuItem onSelect={() => downloadSkill(skill)}>
          <Icon name="download" />
          Download
        </DropdownMenuItem>
        {canManageGrants && (
          <DropdownMenuItem
            onSelect={() =>
              setManaging({
                type: AgentVaultGrantTargetType.Skill,
                id: skill.id,
                name: skill.name
              })
            }
          >
            <Icon name="users" />
            Manage access
          </DropdownMenuItem>
        )}
        {canDelete && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(skill)}>
              <Icon name="trash" />
              Delete skill
            </DropdownMenuItem>
          </>
        )}
      </>
    )
  };

  const canManageSkills = canManageAgentVaultSkills(permission);
  let empty = (
    <EmptyState
      size="sm"
      media="bare"
      icon="book"
      title="No skills granted to you"
      description={
        canManageSkills
          ? "Skills granted to you, directly or through an access bundle, show up here."
          : "Ask an admin to grant you the skills you need, directly or through an access bundle."
      }
      actions={
        canManageSkills ? (
          <Button variant="outline" onClick={() => navigate({ search: allResourcesSearch })}>
            View all skills
          </Button>
        ) : undefined
      }
    />
  );
  if (searchTerm) empty = <NoResultsState onClear={() => setSearch("")} />;
  else if (isAll)
    empty = (
      <EmptyState
        size="sm"
        media="bare"
        icon="book"
        title="No skills yet"
        description="A skill holds instructions agents follow, delivered through access bundles or direct grants."
        actions={
          canCreate ? (
            <Button variant="outline" icon="plus" onClick={() => setCreating(true)}>
              Create skill
            </Button>
          ) : undefined
        }
      />
    );

  return (
    <>
      <Stack gap={24}>
        <PageHeader
          title={isAll ? "All skills" : "Skills"}
          description={
            isAll
              ? "Write the instructions agents follow once, then add each skill to the access bundles that need it or grant it to members directly."
              : "The instructions your agents get, granted to you directly or through access bundles."
          }
          badges={<DocumentationLink href={AgentVaultDocs.skills} subject="skills" />}
          actions={
            isAll && canCreate ? (
              <Button variant="accent" icon="plus" onClick={() => setCreating(true)}>
                Create skill
              </Button>
            ) : undefined
          }
        />
        <FilterBar
          label="Skill filters"
          searchValue={search}
          search={
            <Input
              icon="search"
              aria-label="Search skills"
              placeholder="Search skills..."
              slashShortcut
              maxLength={255}
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
              }}
            />
          }
        />
        <DataTable
          label="Skills"
          rows={skills}
          columns={columns}
          loading={isPending}
          getRowId={(skill) => skill.id}
          rowLabel={(skill) => skill.name}
          rowActions={rowActions}
          // v4-check-ignore row-activate-navigates -- opens the skill sheet in place; the search param only keeps it addressable
          onRowActivate={(skill) => openSheet(skill.id)}
          focusedRowId={skillId}
          empty={empty}
          pagination={
            totalCount > 0 ? (
              <Pagination
                label="Skill pages"
                variant="compact"
                page={page}
                onPageChange={setPage}
                total={totalCount}
                pageSize={perPage}
                pageSizeOptions={[10, 20, 50, 100]}
                onPageSizeChange={(next) => {
                  setPerPage(next);
                  setPage(1);
                }}
              />
            ) : undefined
          }
        />
      </Stack>
      {creating && (
        <CreateSkillDialog
          projectId={projectId}
          onOpenChange={setCreating}
          onCreated={(skill) => openSheet(skill.id)}
        />
      )}
      <DeleteSkillDialog
        projectId={projectId}
        skill={deleting}
        onOpenChange={(open) => !open && setDeleting(undefined)}
      />
      <ManageAccessSheet
        projectId={projectId}
        target={managing}
        onOpenChange={(open) => !open && setManaging(undefined)}
      />
      <SkillSheet
        projectId={projectId}
        skillId={skillId}
        canEdit={canEdit}
        canDelete={canDelete}
        onOpenChange={(open) => !open && closeSheet()}
        onDeleted={() =>
          navigate({ search: (prev) => ({ ...prev, skillId: undefined }), replace: true })
        }
      />
    </>
  );
};

// My skills lists the skills granted to the caller, directly or through a bundle. All skills is the library, which
// lists every skill in the project, so it is for whoever can change it. Which view a link opens depends on the
// caller's permissions, so the page waits for them rather than showing one view and then the other.
export const AgentVaultSkillsPage = () => {
  const { projectId } = useParams({ from: route });
  const { selectedTab } = useSearch({ from: route });
  const { permission, isPending } = useProjectPermission(projectId);
  if (isPending)
    return (
      <>
        <PageTitle title="Skills" />
        <PageLoader label="Loading skills" />
      </>
    );
  const isAll = isAllResourcesView(selectedTab, canManageAgentVaultSkills(permission));
  const canRead = permission.can(
    ProjectPermissionAgentVaultSkillActions.Read,
    ProjectPermissionSub.AgentVaultSkills
  );
  return (
    <TooltipProvider>
      <PageTitle title={isAll ? "All Skills" : "Skills"} />
      {canRead ? (
        <Skills key={`${projectId}:${isAll}`} projectId={projectId} isAll={isAll} />
      ) : (
        <AccessRestricted
          missing={[
            projectPermission(
              ProjectPermissionAgentVaultSkillActions.Edit,
              ProjectPermissionSub.AgentVaultSkills
            )
          ]}
        />
      )}
    </TooltipProvider>
  );
};
