import { useState } from "react";
import { FilterBar } from "@infisical/cipher/patterns/filter-bar";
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
import { Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { RowButton } from "@infisical/cipher/ui/row-link";
import { Meta } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";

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
import { GrantCounts } from "../resources/services-table";
import { DateCell, descriptionLine } from "../resources/shared";
import { downloadSkillVersion } from "../resources/skill-download";
import { CreateSkillDialog, DeleteSkillDialog, SkillSheet } from "../resources/skills";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/skills");
const TABLE = "agentVaultSkillsTable";

// Prototype: skills don't return who holds them yet, so the counts are made up from the skill's ID.
const skillGrantCounts = (skill: TAgentVaultSkill) => {
  const seed = [...skill.id].reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return { users: 1 + (seed % 4), groups: seed % 2, machineIdentities: seed % 3 === 0 ? 1 : 0 };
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
        <RowButton title={skill.name} onClick={() => openSheet(skill.id)}>
          {skill.name}
        </RowButton>
      ),
      secondary: (skill) => descriptionLine(skill.description)
    },
    {
      id: "access",
      header: "Access",
      width: 160,
      render: (skill) => <GrantCounts counts={skillGrantCounts(skill)} />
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
          ? "Skills granted to you show up here."
          : "Ask an admin to grant you the skills you need."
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
        description="A skill holds instructions agents follow. Grant it to the members or groups whose agents need it."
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
          title="Skills"
          description={
            isAll
              ? "Write the instructions agents follow once, then grant each skill to members or groups."
              : "The instructions your agents get."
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
      <PageTitle title="Skills" />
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
