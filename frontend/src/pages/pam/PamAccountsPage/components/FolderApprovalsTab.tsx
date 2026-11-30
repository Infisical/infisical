import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Ban,
  FilterIcon,
  ShieldAlert,
  Trash2,
  User as UserIcon,
  Users as UsersIcon,
  Zap
} from "lucide-react";
import { twMerge } from "tailwind-merge";

import { PamEnterpriseAlertingUpgradeIntent } from "@app/components/license/UpgradeGate";
import { createNotification } from "@app/components/notifications";
import {
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Combobox,
  ConfirmationAlertDialog,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  IconButton,
  Pagination,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Toggle,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { Skeleton } from "@app/components/v3/generic/Skeleton";
import { useOrganization, useProject, useSubscription } from "@app/context";
import {
  getUserTablePreference,
  PreferenceKey,
  setUserTablePreference
} from "@app/helpers/userTablePreferences";
import { useListWorkspaceGroups } from "@app/hooks/api";
import { AlertChannelType, AlertResourceType } from "@app/hooks/api/alerts";
import {
  approvalPolicyQuery,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApproverType
} from "@app/hooks/api/approvalPolicies";
import { useGetOrganizationGroups } from "@app/hooks/api/organization/queries";
import {
  PamAccessRequestStatus,
  PamApproverType,
  PamResourcePermissionActions,
  PamResourcePermissionSub,
  useGetPamApprovalConfig,
  useGetPamSlackApproverMatches,
  useListFolderMembers,
  useListPamAccessRequests,
  usePamFolderPermission,
  useRevokePamAccessRequest,
  useSetPamApprovalConfig
} from "@app/hooks/api/pam";
import {
  SlackDirectMessageReadiness,
  TPamAccessRequest,
  TPamNotificationConfig
} from "@app/hooks/api/pam/types";
import { AlertAction } from "@app/views/Alerts";

import { AccessTypeBadge } from "../../components/AccessTypeBadge";
import { AccountPlatformIcon } from "../../components/AccountPlatformIcon";
import { getRequestStatusInfo, isGrantActive } from "../../components/approvalRequestStatus";
import { AutoApprovalCard } from "../../components/auto-approval/AutoApprovalCard";
import {
  EMPTY_AUTO_APPROVAL_DRAFT,
  isRuleComplete,
  serializeAutoApprovalDraft,
  TAutoApprovalDraft,
  toAutoApprovalConfig,
  toAutoApprovalDraft,
  toRequesterCheckValue,
  TRequesterCheckOptions
} from "../../components/auto-approval/autoApprovalDraft";
import { getRequesterSubtitle } from "../../components/requesterDisplay";
import { usePamProductUsers } from "../../components/usePamProductUsers";
import { ApprovalRequestDetailSheet } from "../../PamApprovalRequestsPage/components/ApprovalRequestDetailSheet";
import { FolderNotificationsSection } from "./FolderNotificationsSection";
import {
  SlackApproverSettings,
  SlackMatchCell,
  TSlackApproverDraft
} from "./SlackApproverSettings";

type ApproverEntry = { type: PamApproverType; id: string };

const MAX_SLACK_MATCH_APPROVERS = 50;

type ApproverOption = {
  value: string;
  label: string;
  kind: PamApproverType;
  subtitle: string;
};

const KIND_ICON: Record<PamApproverType, typeof UserIcon> = {
  [PamApproverType.User]: UserIcon,
  [PamApproverType.Group]: UsersIcon
};

const renderApproverOption = (option: ApproverOption) => {
  const Icon = KIND_ICON[option.kind];
  return (
    <div className="flex items-center gap-2.5">
      <Icon className="size-4 shrink-0 text-muted" />
      <div className="min-w-0">
        <p className="truncate">{option.label}</p>
        {option.subtitle && (
          <p className="truncate text-xs leading-4 text-muted">{option.subtitle}</p>
        )}
      </div>
    </div>
  );
};

type Props = {
  folderId: string;
  onDirtyChange?: (isDirty: boolean) => void;
};

export const FolderApprovalsTab = ({ folderId, onDirtyChange }: Props) => {
  const { currentOrg } = useOrganization();
  const { currentProject } = useProject();
  const { subscription } = useSubscription();
  const { data: config, isLoading } = useGetPamApprovalConfig(folderId);
  const { users: productUsers, userMap: productUserMap } = usePamProductUsers();
  const { data: orgGroups } = useGetOrganizationGroups(currentOrg.id);
  const { data: folderMembers } = useListFolderMembers(folderId);
  const { data: productGroups } = useListWorkspaceGroups(currentProject.id, currentProject.type);
  const setConfig = useSetPamApprovalConfig();

  const [requestsPage, setRequestsPage] = useState(1);
  const [requestsPerPage, setRequestsPerPage] = useState(() =>
    getUserTablePreference("pamFolderAccessRequestsTable", PreferenceKey.PerPage, 10)
  );
  const [requestsStatusFilter, setRequestsStatusFilter] = useState<string>("all");
  const { data: requestsData } = useListPamAccessRequests({
    folderId,
    status: requestsStatusFilter === "all" ? undefined : requestsStatusFilter,
    offset: (requestsPage - 1) * requestsPerPage,
    limit: requestsPerPage
  });
  const folderRequests = requestsData?.requests ?? [];
  const requestsTotalCount = requestsData?.totalCount ?? 0;

  const { data: folderPerm } = usePamFolderPermission(folderId);
  const canRevoke = !!folderPerm?.permission.can(
    PamResourcePermissionActions.RevokeGrants,
    PamResourcePermissionSub.PamResource
  );
  const revokeMutation = useRevokePamAccessRequest();
  const [requestToRevoke, setRequestToRevoke] = useState<TPamAccessRequest | null>(null);
  const [selectedRequest, setSelectedRequest] = useState<TPamAccessRequest | null>(null);

  const confirmRevoke = async () => {
    if (!requestToRevoke) return;
    await revokeMutation.mutateAsync({ grantId: requestToRevoke.grantId! });
    createNotification({ text: "Access revoked", type: "success" });
    setRequestToRevoke(null);
  };

  const [approvers, setApprovers] = useState<ApproverEntry[]>([]);
  const [breakGlassUsers, setBreakGlassApprovers] = useState<ApproverEntry[]>([]);
  const [isDirty, setIsDirty] = useState(false);
  const [notificationConfigs, setNotificationConfigs] = useState<TPamNotificationConfig[]>([]);
  const [autoApprovalDraft, setAutoApprovalDraft] =
    useState<TAutoApprovalDraft>(EMPTY_AUTO_APPROVAL_DRAFT);
  const [showAutoApprovalErrors, setShowAutoApprovalErrors] = useState(false);
  const savedEmailApprovers = config?.emailApproversOnRequest ?? true;
  const [emailApprovers, setEmailApprovers] = useState(savedEmailApprovers);
  const savedSlackApprovers = useMemo<TSlackApproverDraft>(
    () => ({
      enabled: Boolean(config?.slackApprovers?.workflowIntegrationId),
      workflowIntegrationId: config?.slackApprovers?.workflowIntegrationId ?? null,
      allowDecisions: config?.slackApprovers?.allowDecisions ?? false
    }),
    [config]
  );
  const [slackApprovers, setSlackApprovers] = useState<TSlackApproverDraft>(savedSlackApprovers);

  const autoApprovalScope = {
    policyType: ApprovalPolicyType.PamAccess,
    scope: ApprovalPolicyScope.PamFolder,
    scopeId: folderId
  };
  const { data: autoApprovalCatalogData } = useQuery(
    approvalPolicyQuery.autoApprovalCatalog(autoApprovalScope)
  );
  const autoApprovalCatalog = autoApprovalCatalogData?.connections;

  const savedApprovers = useMemo(() => {
    if (!config?.steps?.[0]) return [];
    return config.steps[0].approvers.map((a) => ({ type: a.type, id: a.id }));
  }, [config]);

  const savedBreakGlassUsers = useMemo(
    () => (config?.breakGlassUsers ?? []).map((a) => ({ type: a.type, id: a.id })),
    [config]
  );

  const savedNotificationConfigs = useMemo<TPamNotificationConfig[]>(
    () =>
      (config?.notificationConfigs ?? []).map((c) => ({
        workflowIntegrationId: c.workflowIntegrationId,
        channels: c.channels,
        events: c.events
      })),
    [config]
  );

  const savedAutoApprovalDraft = useMemo(() => toAutoApprovalDraft(config?.autoApproval), [config]);

  const integrationSlugById = useMemo(
    () =>
      Object.fromEntries(
        (config?.notificationConfigs ?? []).map((c) => [c.workflowIntegrationId, c.integrationSlug])
      ),
    [config]
  );

  useEffect(() => {
    setApprovers(savedApprovers);
    setIsDirty(false);
  }, [savedApprovers]);

  useEffect(() => {
    setBreakGlassApprovers(savedBreakGlassUsers);
  }, [savedBreakGlassUsers]);

  useEffect(() => {
    setNotificationConfigs(savedNotificationConfigs);
  }, [savedNotificationConfigs]);

  useEffect(() => {
    setEmailApprovers(savedEmailApprovers);
  }, [savedEmailApprovers]);

  useEffect(() => {
    setSlackApprovers(savedSlackApprovers);
  }, [savedSlackApprovers]);

  useEffect(() => {
    setAutoApprovalDraft(savedAutoApprovalDraft);
    setShowAutoApprovalErrors(false);
  }, [savedAutoApprovalDraft]);

  const isNotifDirty = useMemo(
    () => JSON.stringify(notificationConfigs) !== JSON.stringify(savedNotificationConfigs),
    [notificationConfigs, savedNotificationConfigs]
  );
  const isBreakGlassDirty = useMemo(
    () => JSON.stringify(breakGlassUsers) !== JSON.stringify(savedBreakGlassUsers),
    [breakGlassUsers, savedBreakGlassUsers]
  );
  const isAutoApprovalDirty = useMemo(
    () =>
      serializeAutoApprovalDraft(autoApprovalDraft) !==
      serializeAutoApprovalDraft(savedAutoApprovalDraft),
    [autoApprovalDraft, savedAutoApprovalDraft]
  );
  const isEmailApproversDirty = emailApprovers !== savedEmailApprovers;
  const isSlackApproversDirty =
    JSON.stringify(slackApprovers) !== JSON.stringify(savedSlackApprovers);
  const isAnyDirty =
    isDirty ||
    isNotifDirty ||
    isBreakGlassDirty ||
    isAutoApprovalDirty ||
    isEmailApproversDirty ||
    isSlackApproversDirty;

  const isSlackIntegrationSelected =
    slackApprovers.enabled && Boolean(slackApprovers.workflowIntegrationId);
  const { data: slackMatches } = useGetPamSlackApproverMatches({
    folderId,
    workflowIntegrationId: isSlackIntegrationSelected ? slackApprovers.workflowIntegrationId : null,
    approvers: approvers.slice(0, MAX_SLACK_MATCH_APPROVERS)
  });
  const isSlackColumnShown =
    isSlackIntegrationSelected && slackMatches?.readiness === SlackDirectMessageReadiness.Ready;

  useEffect(() => {
    onDirtyChange?.(isAnyDirty);
    return () => onDirtyChange?.(false);
  }, [isAnyDirty, onDirtyChange]);

  const selectedIds = useMemo(
    () => new Set(approvers.map((a) => `${a.type}:${a.id}`)),
    [approvers]
  );

  const selectedBreakGlassIds = useMemo(
    () => new Set(breakGlassUsers.map((a) => `${a.type}:${a.id}`)),
    [breakGlassUsers]
  );

  const userMap = useMemo(
    () => new Map([...productUserMap].map(([id, u]) => [id, { label: u.name, email: u.email }])),
    [productUserMap]
  );

  const groupMap = useMemo(
    () => new Map((orgGroups ?? []).map((g) => [g.id, g.name])),
    [orgGroups]
  );

  // Approvers must be members of the folder, so the picker only offers folder members.
  const memberUserIds = useMemo(
    () => new Set((folderMembers?.users ?? []).map((m) => m.userId).filter(Boolean)),
    [folderMembers]
  );
  const memberGroupIds = useMemo(
    () => new Set((folderMembers?.groups ?? []).map((m) => m.groupId).filter(Boolean)),
    [folderMembers]
  );

  const approverOptions = useMemo<ApproverOption[]>(() => {
    const groups: ApproverOption[] = (orgGroups ?? [])
      .filter((g) => memberGroupIds.has(g.id) && !selectedIds.has(`group:${g.id}`))
      .map((g) => ({ value: g.id, label: g.name, kind: PamApproverType.Group, subtitle: "Group" }));

    const users: ApproverOption[] = productUsers
      .filter((u) => memberUserIds.has(u.id) && !selectedIds.has(`user:${u.id}`))
      .map((u) => ({ value: u.id, label: u.name, kind: PamApproverType.User, subtitle: u.email }));

    return [...groups, ...users];
  }, [orgGroups, productUsers, selectedIds, memberUserIds, memberGroupIds]);

  const breakGlassOptions = useMemo<ApproverOption[]>(() => {
    const groups: ApproverOption[] = (orgGroups ?? [])
      .filter((g) => memberGroupIds.has(g.id) && !selectedBreakGlassIds.has(`group:${g.id}`))
      .map((g) => ({ value: g.id, label: g.name, kind: PamApproverType.Group, subtitle: "Group" }));

    const users: ApproverOption[] = productUsers
      .filter((u) => memberUserIds.has(u.id) && !selectedBreakGlassIds.has(`user:${u.id}`))
      .map((u) => ({ value: u.id, label: u.name, kind: PamApproverType.User, subtitle: u.email }));

    return [...groups, ...users];
  }, [orgGroups, productUsers, selectedBreakGlassIds, memberUserIds, memberGroupIds]);

  // Unlike approvers, requester checks can name any of the product's users and groups, not only folder
  // members: a requester can reach the folder through a group the rule doesn't name
  const requesterOptions = useMemo<TRequesterCheckOptions>(
    () => [
      ...(productGroups ?? []).map(({ group }) => ({
        value: toRequesterCheckValue(ApproverType.Group, group.id),
        label: group.name,
        subtitle: "Group",
        kind: ApproverType.Group
      })),
      ...productUsers.map((u) => ({
        value: toRequesterCheckValue(ApproverType.User, u.id),
        label: u.name,
        subtitle: u.email,
        kind: ApproverType.User
      }))
    ],
    [productUsers, productGroups]
  );

  const addApprover = (opt: ApproverOption | null) => {
    if (!opt) return;
    setApprovers((prev) => [...prev, { type: opt.kind, id: opt.value }]);
    setIsDirty(true);
  };

  const removeApprover = (index: number) => {
    setApprovers((prev) => prev.filter((_, i) => i !== index));
    setIsDirty(true);
  };

  const addBreakGlassUser = (opt: ApproverOption | null) => {
    if (!opt) return;
    setBreakGlassApprovers((prev) => [...prev, { type: opt.kind, id: opt.value }]);
  };

  const removeBreakGlassUser = (index: number) => {
    setBreakGlassApprovers((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSave = () => {
    if (
      breakGlassUsers.length > 0 &&
      approvers.length === 0 &&
      autoApprovalDraft.rules.length === 0
    ) {
      createNotification({
        type: "error",
        text: "Break-glass users need approvers or auto-approval rules to skip"
      });
      return;
    }

    if (slackApprovers.enabled && !slackApprovers.workflowIntegrationId) {
      createNotification({ type: "error", text: "Select a Slack integration for Slack Approvers" });
      return;
    }

    if (autoApprovalDraft.rules.some((rule) => !isRuleComplete(rule, autoApprovalCatalog))) {
      setShowAutoApprovalErrors(true);
      createNotification({ type: "error", text: "Finish the auto-approval rules before saving" });
      return;
    }

    setConfig.mutate(
      {
        folderId,
        steps: [{ approvers }],
        breakGlassUsers,
        // Legacy Slack configs can only be removed, so they're sent only when one was.
        notificationConfigs: isNotifDirty ? notificationConfigs : undefined,
        autoApproval: isAutoApprovalDirty ? toAutoApprovalConfig(autoApprovalDraft) : undefined,
        emailApproversOnRequest: isEmailApproversDirty ? emailApprovers : undefined,
        slackApprovers: isSlackApproversDirty
          ? {
              workflowIntegrationId: slackApprovers.enabled
                ? slackApprovers.workflowIntegrationId
                : null,
              allowDecisions: slackApprovers.allowDecisions
            }
          : undefined
      },
      {
        onSuccess: () => {
          createNotification({ type: "success", text: "Approval configuration saved" });
          setIsDirty(false);
        }
      }
    );
  };

  const handleDiscard = () => {
    setApprovers(savedApprovers);
    setBreakGlassApprovers(savedBreakGlassUsers);
    setNotificationConfigs(savedNotificationConfigs);
    setAutoApprovalDraft(savedAutoApprovalDraft);
    setShowAutoApprovalErrors(false);
    setEmailApprovers(savedEmailApprovers);
    setSlackApprovers(savedSlackApprovers);
    setIsDirty(false);
  };

  if (isLoading) {
    return (
      <div className="flex flex-col gap-4 p-4">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col gap-4 p-4">
      <AutoApprovalCard
        {...autoApprovalScope}
        draft={autoApprovalDraft}
        onChange={setAutoApprovalDraft}
        showErrors={showAutoApprovalErrors}
        hasApprovers={approvers.length > 0}
        requesterOptions={requesterOptions}
      />

      <Card>
        <CardHeader className="border-b">
          <CardTitle className="text-base">
            Approvers
            <Badge variant="pam">{approvers.length}</Badge>
          </CardTitle>
          <CardDescription>
            Users and groups who can approve access requests for accounts in this folder. Only
            folder members are eligible. Add someone under the Permissions tab first.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel htmlFor="email-approvers-on-request">Email Approvers</FieldLabel>
              <FieldDescription id="email-approvers-on-request-description">
                Approvers get an email for each new access request, in addition to the in-app
                notification.
              </FieldDescription>
            </FieldContent>
            <Toggle
              id="email-approvers-on-request"
              variant="pam"
              aria-describedby="email-approvers-on-request-description"
              checked={emailApprovers}
              onCheckedChange={setEmailApprovers}
            />
          </Field>
          <SlackApproverSettings
            draft={slackApprovers}
            onChange={setSlackApprovers}
            matches={slackMatches}
            isEmailOn={emailApprovers}
            hasUnsavedChanges={isAnyDirty}
            savedIntegration={
              config?.slackApprovers?.workflowIntegrationId && config.slackApprovers.integrationSlug
                ? {
                    value: config.slackApprovers.workflowIntegrationId,
                    label: config.slackApprovers.integrationSlug
                  }
                : undefined
            }
          />
          <Combobox
            isClearable={false}
            value={null}
            options={approverOptions}
            onValueChange={addApprover}
            getOptionValue={(opt) => `${opt.kind}:${opt.value}`}
            getOptionLabel={(opt) => opt.label}
            renderOption={renderApproverOption}
            placeholder="Add a user or group..."
            emptyMessage="No eligible folder members left. Add users or groups to this folder under the Permissions tab first."
          />

          {approvers.length === 0 ? (
            <div className="rounded-md border border-border p-8 text-center text-sm text-muted">
              No approvers configured.
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Approver</TableHead>
                  <TableHead>Type</TableHead>
                  {isSlackColumnShown && <TableHead>Slack</TableHead>}
                  <TableHead variant="action" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {approvers.map((approver, idx) => {
                  const Icon = KIND_ICON[approver.type];
                  const displayName =
                    approver.type === PamApproverType.User
                      ? (userMap.get(approver.id)?.label ?? approver.id)
                      : (groupMap.get(approver.id) ?? approver.id);
                  const subtitle =
                    approver.type === PamApproverType.User
                      ? userMap.get(approver.id)?.email
                      : undefined;

                  return (
                    <TableRow key={`${approver.type}-${approver.id}`} className="h-14">
                      <TableCell>
                        <div className="flex items-center gap-2.5">
                          <Icon className="size-4 shrink-0 text-muted" />
                          <div className="flex flex-col">
                            <span className="text-sm font-medium">{displayName}</span>
                            {subtitle && <span className="text-xs text-muted">{subtitle}</span>}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="neutral">
                          {approver.type === PamApproverType.User ? "User" : "Group"}
                        </Badge>
                      </TableCell>
                      {isSlackColumnShown && (
                        <TableCell>
                          <SlackMatchCell
                            email={subtitle}
                            match={slackMatches?.approvers.find(
                              (match) => match.type === approver.type && match.id === approver.id
                            )}
                          />
                        </TableCell>
                      )}
                      <TableCell variant="action">
                        <IconButton
                          variant="ghost"
                          size="xs"
                          aria-label="Remove approver"
                          className="text-muted hover:text-danger"
                          onClick={() => removeApprover(idx)}
                        >
                          <Trash2 className="size-4" />
                        </IconButton>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="border-b">
          <CardTitle className="text-base">
            Break-Glass Users
            <Badge variant="pam">{breakGlassUsers.length}</Badge>
          </CardTitle>
          <CardDescription>
            Users and groups who can grant themselves access to accounts in this folder in an
            emergency, without an approver. Only applies to accounts whose template has the Allow
            Break-Glass policy on. Every use is recorded in the audit log and emailed to the
            approvers who were skipped.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Combobox
            isClearable={false}
            value={null}
            options={breakGlassOptions}
            onValueChange={addBreakGlassUser}
            getOptionValue={(opt) => `${opt.kind}:${opt.value}`}
            getOptionLabel={(opt) => opt.label}
            renderOption={renderApproverOption}
            placeholder="Add a user or group..."
            emptyMessage="No eligible folder members left. Add users or groups to this folder under the Permissions tab first."
          />

          {breakGlassUsers.length === 0 ? (
            <div className="rounded-md border border-border p-8 text-center text-sm text-muted">
              No break-glass users configured. Nobody can bypass approval in this folder.
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Approver</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead variant="action" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {breakGlassUsers.map((approver, idx) => {
                  const Icon = KIND_ICON[approver.type];
                  const displayName =
                    approver.type === PamApproverType.User
                      ? (userMap.get(approver.id)?.label ?? approver.id)
                      : (groupMap.get(approver.id) ?? approver.id);
                  const subtitle =
                    approver.type === PamApproverType.User
                      ? userMap.get(approver.id)?.email
                      : undefined;

                  return (
                    <TableRow key={`bg-${approver.type}-${approver.id}`} className="h-14">
                      <TableCell>
                        <div className="flex items-center gap-2.5">
                          <Icon className="size-4 shrink-0 text-muted" />
                          <div className="flex flex-col">
                            <span className="text-sm font-medium">{displayName}</span>
                            {subtitle && <span className="text-xs text-muted">{subtitle}</span>}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="neutral">
                          {approver.type === PamApproverType.User ? "User" : "Group"}
                        </Badge>
                      </TableCell>
                      <TableCell variant="action">
                        <IconButton
                          variant="ghost"
                          size="xs"
                          aria-label="Remove break-glass user"
                          className="text-muted hover:text-danger"
                          onClick={() => removeBreakGlassUser(idx)}
                        >
                          <Trash2 className="size-4" />
                        </IconButton>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Alerts</CardTitle>
          <CardDescription>
            Notify email, Slack, webhook, or PagerDuty channels about access request activity for
            accounts in this folder.
          </CardDescription>
          <CardAction>
            <AlertAction
              resourceType={AlertResourceType.PamFolder}
              resourceId={folderId}
              projectId={currentProject.id}
              channelPaywall={
                subscription?.pamEnterpriseAlerting
                  ? undefined
                  : {
                      lockedChannelTypes: [
                        AlertChannelType.SlackApp,
                        AlertChannelType.Slack,
                        AlertChannelType.Webhook,
                        AlertChannelType.PagerDuty
                      ],
                      intent: PamEnterpriseAlertingUpgradeIntent,
                      paywallKey: "pam.folder-alert-channels"
                    }
              }
            />
          </CardAction>
        </CardHeader>
      </Card>

      {savedNotificationConfigs.length > 0 && (
        <FolderNotificationsSection
          configs={notificationConfigs}
          integrationSlugById={integrationSlugById}
          onChange={setNotificationConfigs}
        />
      )}

      <Card>
        <CardHeader className="border-b">
          <CardTitle className="text-base">
            Access Requests
            <Badge variant="pam">{requestsTotalCount}</Badge>
          </CardTitle>
          <CardDescription>
            All access requests submitted for accounts in this folder.
          </CardDescription>
          <CardAction>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton
                  aria-label="Filter requests"
                  variant={requestsStatusFilter !== "all" ? "project" : "outline"}
                  className={twMerge(requestsStatusFilter !== "all" && "text-project")}
                >
                  <FilterIcon />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" sideOffset={2}>
                <DropdownMenuLabel>Status</DropdownMenuLabel>
                {[
                  { value: "all", label: "All" },
                  { value: PamAccessRequestStatus.Pending, label: "Pending Review" },
                  { value: PamAccessRequestStatus.Approved, label: "Approved" },
                  { value: PamAccessRequestStatus.Rejected, label: "Rejected" }
                ].map((opt) => (
                  <DropdownMenuCheckboxItem
                    key={opt.value}
                    checked={requestsStatusFilter === opt.value}
                    onSelect={(e) => {
                      e.preventDefault();
                      setRequestsStatusFilter(opt.value);
                      setRequestsPage(1);
                    }}
                  >
                    {opt.label}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </CardAction>
        </CardHeader>
        <CardContent>
          {requestsTotalCount === 0 ? (
            <div className="rounded-md border border-border p-8 text-center text-sm text-muted">
              No access requests have been submitted for this folder.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Requester</TableHead>
                    <TableHead>Account</TableHead>
                    <TableHead>Requesting</TableHead>
                    <TableHead>Status</TableHead>
                    {canRevoke && <TableHead variant="action" />}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {folderRequests.map((request) => {
                    const status = getRequestStatusInfo(request);
                    const isApproved = request.status === PamAccessRequestStatus.Approved;
                    return (
                      <TableRow
                        key={request.id}
                        className={isApproved ? "cursor-pointer" : undefined}
                        onClick={isApproved ? () => setSelectedRequest(request) : undefined}
                      >
                        <TableCell className="h-[50px]">
                          <div className="flex flex-col">
                            <span className="text-sm font-medium">{request.requesterName}</span>
                            <span className="text-xs text-muted">
                              {getRequesterSubtitle(request)}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell className="text-sm">
                          <div className="flex items-center gap-2">
                            {request.accountType && (
                              <AccountPlatformIcon accountType={request.accountType} size={16} />
                            )}
                            {request.accountName ?? "-"}
                          </div>
                        </TableCell>
                        <TableCell>
                          <AccessTypeBadge accessType={request.accessType} />
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-1.5">
                            {status.isAutoApproved ? (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Badge variant={status.variant}>
                                    <Zap className="mr-1 size-3" />
                                    {status.label}
                                  </Badge>
                                </TooltipTrigger>
                                <TooltipContent>
                                  {`Approved by the rule "${
                                    request.autoApproval?.rules.find(
                                      (rule) => rule.id === request.autoApproval?.approvedByRuleId
                                    )?.name ?? "auto-approval"
                                  }"`}
                                </TooltipContent>
                              </Tooltip>
                            ) : (
                              <Badge variant={status.variant}>{status.label}</Badge>
                            )}
                            {request.isBreakGlass && (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Badge variant="danger">
                                    <ShieldAlert className="mr-1 size-3" />
                                    Break-glass
                                  </Badge>
                                </TooltipTrigger>
                                <TooltipContent>
                                  {request.bypassReason ? ` Reason: "${request.bypassReason}"` : ""}
                                </TooltipContent>
                              </Tooltip>
                            )}
                          </div>
                        </TableCell>
                        {canRevoke && (
                          <TableCell variant="action" onClick={(e) => e.stopPropagation()}>
                            {isGrantActive(request) && (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <IconButton
                                    variant="ghost"
                                    size="xs"
                                    aria-label="Revoke access"
                                    className="text-muted hover:text-danger"
                                    onClick={() => setRequestToRevoke(request)}
                                  >
                                    <Ban className="size-4" />
                                  </IconButton>
                                </TooltipTrigger>
                                <TooltipContent>Revoke access</TooltipContent>
                              </Tooltip>
                            )}
                          </TableCell>
                        )}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
          {requestsTotalCount > requestsPerPage && (
            <Pagination
              count={requestsTotalCount}
              page={requestsPage}
              perPage={requestsPerPage}
              onChangePage={setRequestsPage}
              onChangePerPage={(newPerPage) => {
                setRequestsPerPage(newPerPage);
                setRequestsPage(1);
                setUserTablePreference(
                  "pamFolderAccessRequestsTable",
                  PreferenceKey.PerPage,
                  newPerPage
                );
              }}
            />
          )}
        </CardContent>
      </Card>

      <ApprovalRequestDetailSheet
        request={selectedRequest}
        isOpen={!!selectedRequest}
        onOpenChange={(open) => !open && setSelectedRequest(null)}
        canRevokeGrants={canRevoke}
      />
      <ConfirmationAlertDialog
        isOpen={!!requestToRevoke}
        onOpenChange={(open) => {
          if (!open) setRequestToRevoke(null);
        }}
        title="Revoke Access"
        description="Are you sure you want to revoke this user's approved access?"
        confirmKey="revoke"
        confirmLabel="Revoke"
        onConfirm={confirmRevoke}
      />

      <div aria-hidden className="h-8 shrink-0" />
      {isAnyDirty && (
        <div className="sticky bottom-0 -mx-4 mt-auto -mb-4 flex items-center justify-end gap-2 border-t border-border bg-popover px-4 py-3">
          <Button type="button" variant="ghost" onClick={handleDiscard}>
            Discard
          </Button>
          <Button variant="pam" isPending={setConfig.isPending} onClick={handleSave}>
            Save Changes
          </Button>
        </div>
      )}
    </div>
  );
};
