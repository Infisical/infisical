import { useState } from "react";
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
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { Select } from "@infisical/cipher/ui/select";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Heading, Meta } from "@infisical/cipher/ui/text";

import { actorIdsPayload } from "@app/helpers/agentVaultMembers";
import { AgentVaultGrantTargetType, AgentVaultMemberType } from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultGrantCandidate,
  TAgentVaultGrantMember,
  TAgentVaultGrantTarget,
  TAgentVaultProductActor
} from "@app/hooks/api/agentVault/types";
import { ProjectMembershipRole } from "@app/hooks/api/roles/types";
import { useDebounce } from "@app/hooks/useDebounce";

import { PendingInvitationBadge } from "../../access/product/agent-vault/shared";
import { failed, saved, toast } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import {
  AgentVaultDocs,
  MEMBER_KIND,
  memberDisplayName,
  memberSubtitle,
  nameList
} from "./agent-vault-utils";
import { DateCell } from "./shared";

const PER_PAGE = 20;
const AVAILABLE_PREVIEW_LIMIT = 20;
const ALL = "all";

type TActor = TAgentVaultGrantMember | TAgentVaultGrantCandidate;

const memberKey = (member: TActor) => `${member.type}:${member.id}`;

const MemberCell = ({ member }: { member: TActor }) => (
  <Inline gap={8} align="center" wrap={false}>
    <Icon icon={MEMBER_KIND[member.type].icon} />
    <Stack gap={0} align="start" style={{ minWidth: 0 }}>
      <span title={memberDisplayName(member)}>{memberDisplayName(member)}</span>
      <Meta mono={false}>{memberSubtitle(member)}</Meta>
    </Stack>
  </Inline>
);

const pendingInvitation = (member: TActor) =>
  member.type === AgentVaultMemberType.User && member.isOrgMembershipPending ? (
    <PendingInvitationBadge />
  ) : null;

// How a member can use the target without a grant of their own, so an admin sees that granting it adds nothing, or
// that revoking it leaves them that access.
const otherAccessBadge = (member: TActor, noun: string) => {
  if (
    member.otherAccess?.isAdmin ||
    ("role" in member && member.role === ProjectMembershipRole.Admin)
  ) {
    return (
      <Badge tone="soft" reason={`Admins can use every ${noun} without a grant.`}>
        Admin
      </Badge>
    );
  }
  const { accessBundles = [], groups = [] } = member.otherAccess ?? {};
  const first = accessBundles[0] ?? groups[0];
  if (!first) return null;
  const others = accessBundles.length + groups.length - 1;
  const through = [
    accessBundles.length > 0 &&
      `the ${nameList(accessBundles.map(({ name }) => name))} access bundle${accessBundles.length === 1 ? "" : "s"}`,
    groups.length > 0 &&
      `the ${nameList(groups.map(({ name }) => name))} group${groups.length === 1 ? "" : "s"}`
  ].filter(Boolean);
  return (
    <Badge
      tone="soft"
      icon={accessBundles.length > 0 ? "package" : "users"}
      reason={`Can use this ${noun} through ${through.join(" and ")}.`}
    >
      {`Via ${first.name}${others > 0 ? ` +${others}` : ""}`}
    </Badge>
  );
};

export type TManageAccessTarget = TAgentVaultGrantTarget & { name: string };

// A service or skill lists only its own grants, so those who reach it through a bundle sit among the candidates, and
// the copy says what the grant is rather than calling them people without access.
const TARGET_COPY = {
  [AgentVaultGrantTargetType.AccessBundle]: {
    noun: "access bundle",
    docsUrl: AgentVaultDocs.accessBundles,
    docsSubject: "access bundles",
    description: (name: string) => `Who can create sessions with ${name}.`,
    grantedTitle: "Has access",
    candidatesTitle: "No access",
    grantedLabel: "Members with access to",
    candidatesLabel: "Members without access to",
    grantedError: "Couldn't load members with access",
    candidatesError: "Couldn't load members without access",
    emptyTitle: "No one has access yet",
    everyoneHolds: "Everyone in this project already has this bundle.",
    alreadyHolds: "already has this access bundle",
    revokeDescription:
      "Any active session they hold stops reaching its hosts at the next proxy poll."
  },
  [AgentVaultGrantTargetType.Service]: {
    noun: "service",
    docsUrl: AgentVaultDocs.serviceDirectGrants,
    docsSubject: "direct grants",
    description: (name: string) => `Who holds ${name} on its own, without an access bundle.`,
    grantedTitle: "Granted",
    candidatesTitle: "Not granted",
    grantedLabel: "Members granted",
    candidatesLabel: "Members not granted",
    grantedError: "Couldn't load granted members",
    candidatesError: "Couldn't load members to grant",
    emptyTitle: "No one is granted yet",
    everyoneHolds: "Everyone in this project is already granted this service.",
    alreadyHolds: "is already granted this service",
    revokeDescription:
      "They keep this service if an access bundle, a group, or the Admin role still gives it to them. Otherwise their sessions lose it at the next proxy poll, and their personal values for it are deleted."
  },
  [AgentVaultGrantTargetType.Skill]: {
    noun: "skill",
    docsUrl: AgentVaultDocs.skillDirectGrants,
    docsSubject: "direct grants",
    description: (name: string) => `Who holds ${name} on its own, without an access bundle.`,
    grantedTitle: "Granted",
    candidatesTitle: "Not granted",
    grantedLabel: "Members granted",
    candidatesLabel: "Members not granted",
    grantedError: "Couldn't load granted members",
    candidatesError: "Couldn't load members to grant",
    emptyTitle: "No one is granted yet",
    everyoneHolds: "Everyone in this project is already granted this skill.",
    alreadyHolds: "is already granted this skill",
    revokeDescription:
      "They keep this skill if an access bundle, a group, or the Admin role still gives it to them. Otherwise their agents stop receiving it the next time one starts."
  }
};

const ManageAccessContent = ({
  projectId,
  target
}: {
  projectId: string;
  target: TManageAccessTarget;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const copy = TARGET_COPY[target.type];
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  const [page, setPage] = useState(1);
  const [type, setType] = useState<AgentVaultMemberType | typeof ALL>(ALL);
  const [revoking, setRevoking] = useState<TAgentVaultGrantMember>();
  const searchParam = debouncedSearch.trim() || undefined;
  const actorType = type === ALL ? undefined : type;

  const {
    data,
    isPending,
    isPlaceholderData: isMembersPlaceholder,
    error: membersError
  } = resources.useGrantMembers(projectId, target, {
    actorType,
    search: searchParam,
    limit: PER_PAGE,
    offset: (page - 1) * PER_PAGE
  });
  const {
    data: available,
    isPending: isAvailablePending,
    isPlaceholderData: isAvailablePlaceholder,
    isFetching: isAvailableFetching,
    error: availableError
  } = resources.useAvailableGrantMembers(
    projectId,
    target,
    { actorType, search: searchParam, limit: AVAILABLE_PREVIEW_LIMIT },
    true
  );
  const addMembers = resources.useAddGrants(projectId);
  const revokeMembers = resources.useRevokeGrants(projectId);

  const matchesType = (member: TActor) => !actorType || member.type === actorType;
  const shownMembers = data?.members ?? [];
  const members = shownMembers.filter(matchesType);
  const totalCount = data?.totalCount ?? 0;
  const shownCandidates = available?.members ?? [];
  const candidates = shownCandidates.filter(matchesType);
  const candidateCount = available?.totalCount ?? 0;
  const isMembersLoading =
    isPending || (Boolean(isMembersPlaceholder) && shownMembers.length > 0 && !members.length);
  const isAvailableLoading =
    isAvailablePending ||
    (Boolean(isAvailablePlaceholder) && shownCandidates.length > 0 && !candidates.length);

  const grant = async (member: TAgentVaultProductActor) => {
    const name = memberDisplayName(member);
    try {
      const { members: granted } = await addMembers.mutateAsync({
        target,
        ...actorIdsPayload([member])
      });
      if (granted.length) saved(`Granted ${name} access to ${target.name}`);
      else
        toast({
          tone: "neutral",
          title: `${name} ${copy.alreadyHolds}`
        });
    } catch (error) {
      failed(`Failed to grant ${name} access`, error);
    }
  };

  const revokeActions: DataTableRowActions<TAgentVaultGrantMember> = {
    renderMenu: (member) => (
      <DropdownMenuItem
        variant="destructive"
        disabledReason={revokeMembers.isPending ? "Wait for access to be revoked" : undefined}
        onSelect={() => setRevoking(member)}
      >
        <Icon name="x" />
        Revoke access
      </DropdownMenuItem>
    )
  };

  const otherAccessColumn: DataTableColumn<TActor> = {
    id: "otherAccess",
    header: "Other access",
    hideHeader: true,
    align: "end",
    // The table draws a dash in a cell that renders null, which in this headerless column would read as a value.
    render: (member) => otherAccessBadge(member, copy.noun) ?? <span />
  };

  const memberColumns: DataTableColumn<TAgentVaultGrantMember>[] = [
    {
      id: "member",
      header: "Member",
      grow: true,
      text: memberDisplayName,
      render: (member) => <MemberCell member={member} />,
      badges: pendingInvitation
    },
    otherAccessColumn,
    {
      id: "granted",
      header: "Granted",
      width: 128,
      render: (member) => <DateCell value={member.grantedAt} />
    }
  ];

  const candidateColumns: DataTableColumn<TAgentVaultGrantCandidate>[] = [
    {
      id: "member",
      header: "Member",
      grow: true,
      text: memberDisplayName,
      render: (member) => <MemberCell member={member} />,
      badges: pendingInvitation
    },
    otherAccessColumn,
    {
      id: "grant",
      header: "Grant access",
      hideHeader: true,
      align: "end",
      render: (member) => (
        <Button
          variant="outline"
          size="sm"
          disabledReason={
            (addMembers.isPending && "Wait for access to be granted") ||
            (isAvailableFetching && "Loading members") ||
            undefined
          }
          aria-label={`Grant access to ${memberDisplayName(member)}`}
          onClick={() => grant(member)}
        >
          Grant access
        </Button>
      )
    }
  ];

  const noResults =
    searchParam || type !== ALL ? (
      <NoResultsState
        filters={type !== ALL}
        onClear={() => {
          setSearch("");
          setType(ALL);
          setPage(1);
        }}
      />
    ) : undefined;

  return (
    <>
      <SheetHeader>
        <SheetTitle badges={<DocumentationLink href={copy.docsUrl} subject={copy.docsSubject} />}>
          Manage access
        </SheetTitle>
        <SheetDescription>{copy.description(target.name)}</SheetDescription>
      </SheetHeader>
      <SheetBody>
        <Stack gap={24}>
          <Inline gap={8} wrap={false}>
            <Input
              icon="search"
              aria-label="Search members"
              placeholder="Search users, groups, and machine identities..."
              value={search}
              maxLength={255}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
              }}
            />
            <Select
              label="Member type"
              width="sm"
              value={type}
              options={[
                { value: ALL, label: "All types" },
                { value: AgentVaultMemberType.User, label: "Users" },
                { value: AgentVaultMemberType.Group, label: "Groups" },
                {
                  value: AgentVaultMemberType.MachineIdentity,
                  label: "Machine identities"
                }
              ]}
              onChange={(next) => {
                setType(next as AgentVaultMemberType | typeof ALL);
                setPage(1);
              }}
            />
          </Inline>
          <Stack gap={8}>
            <Heading level={3} size="subsection">
              {copy.grantedTitle}
            </Heading>
            <DataTable
              ghost={false}
              label={`${copy.grantedLabel} ${target.name}`}
              rows={members}
              columns={memberColumns}
              getRowId={memberKey}
              rowLabel={memberDisplayName}
              loading={isMembersLoading}
              loadingRows={3}
              rowActions={revokeActions}
              empty={
                membersError ? (
                  <EmptyState size="sm" media="bare" icon="alert" title={copy.grantedError} />
                ) : (
                  (noResults ?? (
                    <EmptyState size="sm" media="bare" icon="users" title={copy.emptyTitle} />
                  ))
                )
              }
              pagination={
                totalCount > PER_PAGE ? (
                  <Pagination
                    label="Members with access pages"
                    variant="compact"
                    page={page}
                    total={totalCount}
                    pageSize={PER_PAGE}
                    onPageChange={setPage}
                  />
                ) : undefined
              }
            />
          </Stack>
          <Stack gap={8}>
            <Heading level={3} size="subsection">
              {copy.candidatesTitle}
            </Heading>
            <DataTable
              ghost={false}
              label={`${copy.candidatesLabel} ${target.name}`}
              rows={candidates}
              columns={candidateColumns}
              getRowId={memberKey}
              rowLabel={memberDisplayName}
              loading={isAvailableLoading}
              loadingRows={2}
              empty={
                availableError ? (
                  <EmptyState size="sm" media="bare" icon="alert" title={copy.candidatesError} />
                ) : (
                  (noResults ?? (
                    <EmptyState size="sm" media="bare" icon="users" title={copy.everyoneHolds} />
                  ))
                )
              }
              end={
                candidateCount > candidates.length ? (
                  <Meta mono={false}>
                    {`Showing the first ${AVAILABLE_PREVIEW_LIMIT} of ${candidateCount}. Search to find someone else.`}
                  </Meta>
                ) : undefined
              }
            />
          </Stack>
        </Stack>
      </SheetBody>
      <SheetFooter>
        <Meta mono={false}>Changes save automatically</Meta>
      </SheetFooter>
      <AlertDialog
        open={Boolean(revoking)}
        onOpenChange={(open) => !open && setRevoking(undefined)}
      >
        <AlertDialogContent tone="danger">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {`Revoke access for ${revoking ? memberDisplayName(revoking) : ""}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>{copy.revokeDescription}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                if (!revoking) return;
                const name = memberDisplayName(revoking);
                try {
                  await revokeMembers.mutateAsync({
                    target,
                    ...actorIdsPayload([revoking])
                  });
                  saved(`Revoked ${name} from ${target.name}`);
                  if (members.length === 1 && page > 1) setPage(page - 1);
                } catch (error) {
                  failed(`Failed to revoke ${name}`, error);
                }
                setRevoking(undefined);
              }}
            >
              Revoke access
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

// Grants an access bundle, or a service or skill on its own.
export const ManageAccessSheet = ({
  projectId,
  target,
  onOpenChange
}: {
  projectId: string;
  target?: TManageAccessTarget;
  onOpenChange: (open: boolean) => void;
}) => (
  <Sheet open={Boolean(target)} onOpenChange={onOpenChange}>
    <SheetContent size="lg">
      {target && (
        <ManageAccessContent
          key={`${target.type}:${target.id}`}
          projectId={projectId}
          target={target}
        />
      )}
    </SheetContent>
  </Sheet>
);
