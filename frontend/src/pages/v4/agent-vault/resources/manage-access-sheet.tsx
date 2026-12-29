import { useEffect, useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  DiscardChangesAlertDialog,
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { DurationInput } from "@infisical/cipher/ui/duration-input";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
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
import { Heading, Meta, SmallText, StatusText } from "@infisical/cipher/ui/text";
import { format } from "date-fns";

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
import { NoExpiry } from "../../components/no-expiry";
import { useV4Adapter } from "../../data/adapters";
import {
  AgentVaultDocs,
  MEMBER_KIND,
  formatMoment,
  memberDisplayName,
  memberSubtitle,
  nameList
} from "./agent-vault-utils";
import { CUSTOM_TTL, NEVER_TTL, TTL_PRESETS, customTtlError } from "./expiry";
import { DateCell } from "./shared";

const PER_PAGE = 20;
const AVAILABLE_PREVIEW_LIMIT = 20;
const ALL = "all";

type TActor = TAgentVaultGrantMember | TAgentVaultGrantCandidate;

const memberKey = (member: TActor) => `${member.type}:${member.id}`;

const memberCell = {
  media: (member: TActor) => <Icon icon={MEMBER_KIND[member.type].icon} />,
  secondary: memberSubtitle
};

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

// The members granted a target and the ones who could be, changed in place. Changes save as they're made.
export const ManageAccessPanel = ({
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
  const [customMember, setCustomMember] = useState<TAgentVaultProductActor>();
  const [duration, setDuration] = useState("");
  const durationError = customTtlError(duration);
  const completed = useRef(false);
  const durationGuard = useDiscardChangesGuard({
    isDirty: Boolean(duration),
    onDiscard: () => setCustomMember(undefined)
  });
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

  // Expiry can remove the last member on the current page without a manual revoke.
  useEffect(() => {
    const lastPage = Math.max(1, Math.ceil(totalCount / PER_PAGE));
    if (!isPending && !isMembersPlaceholder && !membersError && page > lastPage) setPage(lastPage);
  }, [isPending, isMembersPlaceholder, membersError, page, totalCount]);
  const shownCandidates = available?.members ?? [];
  const candidates = shownCandidates.filter(matchesType);
  const candidateCount = available?.totalCount ?? 0;
  const isMembersLoading =
    isPending || (Boolean(isMembersPlaceholder) && shownMembers.length > 0 && !members.length);
  const isAvailableLoading =
    isAvailablePending ||
    (Boolean(isAvailablePlaceholder) && shownCandidates.length > 0 && !candidates.length);

  const grant = async (member: TAgentVaultProductActor, expiry?: string) => {
    const name = memberDisplayName(member);
    try {
      const { members: granted } = await addMembers.mutateAsync({
        target,
        ...actorIdsPayload([member]),
        ...(expiry !== undefined && { expiry })
      });
      if (granted.length) {
        const until = granted[0].expiresAt;
        saved(
          `Granted ${name} access to ${target.name}${until ? ` until ${formatMoment(until)}` : ""}`
        );
      } else
        toast({
          tone: "neutral",
          title: `${name} ${copy.alreadyHolds}`,
          description: "The existing grant is unchanged."
        });
      return true;
    } catch (error) {
      failed(`Failed to grant ${name} access`, error);
      return false;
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
      ...memberCell,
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

  if (members.some((member) => member.expiresAt)) {
    memberColumns.push({
      id: "expiry",
      header: "Expires",
      render: ({ expiresAt }) =>
        expiresAt ? (
          <StatusText icon="clock" tone="neutral" reason={formatMoment(expiresAt)}>
            {format(new Date(expiresAt), "MMM d, h:mm a")}
          </StatusText>
        ) : (
          <NoExpiry />
        )
    });
  }

  const candidateColumns: DataTableColumn<TAgentVaultGrantCandidate>[] = [
    {
      id: "member",
      header: "Member",
      grow: true,
      text: memberDisplayName,
      ...memberCell,
      badges: pendingInvitation
    },
    otherAccessColumn,
    {
      id: "grant",
      header: "Grant access",
      hideHeader: true,
      align: "end",
      render: (member) => {
        const disabledReason =
          (addMembers.isPending && "Wait for access to be granted") ||
          (isAvailableFetching && "Loading members") ||
          undefined;
        const label = `Grant access to ${memberDisplayName(member)}`;
        if (target.type === AgentVaultGrantTargetType.Skill) {
          return (
            <Button
              variant="outline"
              size="sm"
              disabledReason={disabledReason}
              aria-label={label}
              onClick={() => grant(member)}
            >
              Grant access
            </Button>
          );
        }
        return (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                disabledReason={disabledReason}
                aria-label={label}
                layout="trigger"
              >
                Grant access
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {TTL_PRESETS.map(({ value, label: choice }) => (
                <DropdownMenuItem
                  key={value}
                  onSelect={() => {
                    if (value === CUSTOM_TTL) {
                      completed.current = false;
                      setDuration("");
                      setCustomMember(member);
                    } else {
                      grant(member, value === NEVER_TTL ? undefined : value);
                    }
                  }}
                >
                  {choice}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        );
      }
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
      <MultiStep
        variant="dialog"
        completeVariant="accent"
        open={Boolean(customMember)}
        onOpenChange={(open) => {
          if (open) return;
          if (completed.current) setCustomMember(undefined);
          else durationGuard.requestDiscard();
        }}
        title="Grant temporary access"
        completeLabel="Grant access"
        onComplete={async () => {
          if (!customMember || durationError) return false;
          completed.current = await grant(customMember, duration);
          return completed.current;
        }}
        steps={[
          {
            title: "Review",
            disabledReason: duration ? durationError : "Enter a duration first",
            content: (
              <Stack gap={12}>
                {customMember && (
                  <SmallText muted>
                    {`Grant ${memberDisplayName(customMember)} access to ${target.name}.`}
                  </SmallText>
                )}
                <Field
                  label="Duration"
                  description="Starts when you confirm."
                  error={duration ? durationError : undefined}
                >
                  <DurationInput
                    aria-label="Custom expiry"
                    value={duration}
                    invalid={Boolean(duration && durationError)}
                    placeholder="1"
                    onChange={setDuration}
                  />
                </Field>
              </Stack>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog
        {...durationGuard.discardDialogProps}
        description="The temporary access you set will be lost."
      />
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

const ManageAccessContent = ({
  projectId,
  target
}: {
  projectId: string;
  target: TManageAccessTarget;
}) => {
  const copy = TARGET_COPY[target.type];
  return (
    <>
      <SheetHeader>
        <SheetTitle badges={<DocumentationLink href={copy.docsUrl} subject={copy.docsSubject} />}>
          Manage access
        </SheetTitle>
        <SheetDescription>{copy.description(target.name)}</SheetDescription>
      </SheetHeader>
      <SheetBody>
        <ManageAccessPanel projectId={projectId} target={target} />
      </SheetBody>
      <SheetFooter>
        <Meta mono={false}>Changes save automatically</Meta>
      </SheetFooter>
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
