import { type ReactNode, useMemo, useState } from "react";
import { FormProvider, useForm } from "react-hook-form";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { DetailLayout, Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList, type DataListItem } from "@infisical/cipher/ui/list";
import { Loader } from "@infisical/cipher/ui/loader";
import { MiddleTruncate } from "@infisical/cipher/ui/middle-truncate";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { RowButton } from "@infisical/cipher/ui/row-link";
import { Meta } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useParams } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAuditLogsActions,
  ProjectPermissionSecretSyncActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { Timezone } from "@app/helpers/datetime";
import { SECRET_SYNC_MAP } from "@app/helpers/secretSyncs";
import { AlertResourceType } from "@app/hooks/api/alerts/types";
import { eventToNameMap, userAgentTypeToNameMap } from "@app/hooks/api/auditLogs/constants";
import { ActorType, EventType } from "@app/hooks/api/auditLogs/enums";
import type { Actor, AuditLog } from "@app/hooks/api/auditLogs/types";
import { SecretSync, SecretSyncStatus } from "@app/hooks/api/secretSyncs/enums";
import type { TSecretSync } from "@app/hooks/api/secretSyncs/types";
import { ProviderIcon } from "@app/pages/v4/components/provider-icon";

import { Dash } from "../../access/org/detail-parts";
import { useProjectPermission } from "../../access/permissions";
import { useProjectScope } from "../../access/project/scope";
import { formatDateTime } from "../../access/roles";
import { AccessRestricted, projectPermission } from "../../access/ui";
import { useAlertMembers } from "../../cert-manager/SettingsPage/alert-members";
import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { orgHref, useGo, v4Path } from "../../links";
import { TruncatedValue } from "../../networking/truncated-value";
import { LogDetails } from "../../organization/AuditLogsPage/AuditLogsPage";
import { type EditSection, EditSyncSheet } from "../IntegrationsPage/secret-syncs/edit-sync-sheet";
import {
  destinationNameOf,
  INITIAL_SYNC_LABEL,
  initialSyncCopy,
  messageOf,
  plainValueOf,
  sourcePathOf,
  syncsHref
} from "../IntegrationsPage/secret-syncs/model";
import {
  AutoSyncOff,
  DeletionProtected,
  SyncDialog,
  type SyncDialogKind,
  SyncJobs,
  SyncMenuItems,
  SyncStatus,
  useSyncActions
} from "../IntegrationsPage/secret-syncs/parts";
import {
  failureAlertReviewItems,
  toSavedFailureAlert
} from "../OverviewPage/secrets/secret-sync/failure-alert";
import { SYNC_VIEWS } from "../OverviewPage/secrets/secret-sync/sync-views";

const route = v4Path(
  "/organizations/$orgId/projects/secret-management/$projectId/integrations/secret-syncs/$destination/$syncId"
);

const enabledText = (value: unknown) => (value ? "Enabled" : "Disabled");

const present = (value: ReactNode) => value !== undefined && value !== null && value !== "";

const reviewItems = (items: (readonly [string, ReactNode])[]): DataListItem[] =>
  items.filter(([, value]) => present(value)).map(([label, value]) => [label, value]);

const LOG_PAGE_SIZE = 50;
const MAX_LOG_DAYS = 60;
const SYNC_EVENTS = [
  EventType.SECRET_SYNC_SYNC_SECRETS,
  EventType.SECRET_SYNC_REMOVE_SECRETS,
  EventType.SECRET_SYNC_IMPORT_SECRETS
];

const actorName = (actor: Actor) => {
  if (actor.type === ActorType.USER) return actor.metadata.email;
  if (actor.type === ActorType.IDENTITY || actor.type === ActorType.SERVICE)
    return actor.metadata.name;
  return actor.type === ActorType.PLATFORM ? "Platform" : actor.type;
};

const logColumns = (onOpen: (log: AuditLog) => void): DataTableColumn<AuditLog>[] => [
  {
    id: "time",
    header: "Time",
    width: 200,
    render: (log) => <Meta>{formatDateTime(log.createdAt)}</Meta>
  },
  {
    id: "event",
    header: "Event",
    primary: true,
    grow: true,
    text: (log) => eventToNameMap[log.event.type] ?? log.event.type,
    render: (log) => (
      <RowButton onClick={() => onOpen(log)}>
        {eventToNameMap[log.event.type] ?? log.event.type}
      </RowButton>
    )
  },
  {
    id: "actor",
    header: "Actor",
    width: 220,
    text: (log) => actorName(log.actor),
    render: (log) => <MiddleTruncate text={actorName(log.actor)} />
  },
  {
    id: "source",
    header: "Source",
    width: 160,
    dropFirst: true,
    render: (log) => userAgentTypeToNameMap[log.userAgentType] ?? log.userAgentType
  }
];

const LogsCard = ({ sync }: { sync: TSecretSync }) => {
  const { organization } = useV4Session();
  const { data: plan } = useV4Adapter("auditLogs").usePlan(organization.id);
  const { permission } = useProjectPermission(sync.projectId);
  const readable = permission.can(
    ProjectPermissionAuditLogsActions.Read,
    ProjectPermissionSub.AuditLogs
  );
  const days = Math.min(plan?.auditLogsRetentionDays ?? (plan ? Infinity : 30), MAX_LOG_DAYS);
  const [opened, setOpened] = useState<AuditLog | null>(null);
  const columns = useMemo(() => logColumns(setOpened), []);
  const [range] = useState(() => {
    const endDate = new Date();
    return { endDate, startDate: new Date(endDate.getTime() - days * 24 * 3600 * 1000) };
  });
  const logs = useV4Adapter("org").useAuditLogs(
    {
      ...range,
      limit: LOG_PAGE_SIZE,
      eventType: SYNC_EVENTS,
      eventMetadata: { syncId: sync.id },
      projectId: sync.projectId
    },
    sync.projectId,
    { enabled: readable }
  );
  if (plan && !plan.auditLogs)
    return (
      <Card variant="framed" title="Sync logs">
        <EmptyState
          size="sm"
          icon="lock"
          title="Upgrade your plan to view sync logs"
          actions={
            <Button variant="outline" asChild>
              <a href={orgHref(organization.id, "/billing")}>View plans</a>
            </Button>
          }
        />
      </Card>
    );
  if (!readable)
    return (
      <Card variant="framed" title="Sync logs">
        <EmptyState size="sm" icon="lock" title="Your role doesn't allow viewing sync logs" />
      </Card>
    );
  const rows = logs.error ? [] : (logs.data?.pages ?? []).flat();
  const canLoadMore = logs.hasNextPage && logs.data?.pages.at(-1)?.length === LOG_PAGE_SIZE;
  return (
    <Card variant="framed" title="Sync logs" footerPlacement="frame">
      <DataTable
        label="Sync logs"
        stackBelow={640}
        persistentStatus={
          rows.length > 0
            ? `${rows.length.toLocaleString("en-US")}${canLoadMore ? "+" : ""} events in the last ${days} days`
            : `Last ${days} days`
        }
        loadMore={
          canLoadMore
            ? { loading: logs.isFetchingNextPage, onClick: () => logs.fetchNextPage() }
            : undefined
        }
        rows={rows}
        columns={columns}
        loading={logs.isPending && !logs.error}
        loadingRows={3}
        getRowId={(log) => log.id}
        rowLabel={(log) => `${log.event.type} at ${formatDateTime(log.createdAt)}`}
        empty={
          logs.error ? (
            <EmptyState
              size="sm"
              media="bare"
              icon="alert-c"
              title="Couldn't load sync logs"
              actions={
                <Button variant="outline" onClick={() => logs.refetch()}>
                  Try again
                </Button>
              }
            />
          ) : (
            <EmptyState size="sm" media="bare" icon="history" title="No sync events yet" />
          )
        }
      />
      <LogDetails log={opened} timezone={Timezone.Local} onClose={() => setOpened(null)} />
    </Card>
  );
};

const SyncDetails = ({
  sync,
  orgId,
  projectId,
  environments
}: {
  sync: TSecretSync;
  orgId: string;
  projectId: string;
  environments: readonly { id: string; name: string; slug: string }[];
}) => {
  const go = useGo();
  const actions = useSyncActions(projectId);
  const [dialog, setDialog] = useState<SyncDialogKind>();
  const [editing, setEditing] = useState<EditSection>();
  const name = destinationNameOf(sync.destination);
  const listHref = syncsHref(orgId, projectId);
  const editBlock = actions.blockFor(sync, ProjectPermissionSecretSyncActions.Edit);
  const syncBlock = actions.blockFor(sync, ProjectPermissionSecretSyncActions.SyncSecrets);
  const view = SYNC_VIEWS[sync.destination];
  const reviewForm = useForm({
    values: { connection: sync.connection, destinationConfig: sync.destinationConfig }
  });
  const failure = messageOf(sync.syncStatus, sync.lastSyncMessage);
  const note = sync.syncStatus === SecretSyncStatus.Succeeded ? sync.lastSyncMessage : null;
  const options = sync.syncOptions as Record<string, unknown>;
  const sourceDeleted = !sync.folder || !sync.environment;
  const alerts = useV4Adapter("certManagerSettings").useAlerts({
    resourceType: AlertResourceType.SecretSync,
    resourceId: sync.id,
    projectId
  });
  const failureAlert = toSavedFailureAlert(alerts.data);
  const members = useAlertMembers(projectId);
  const failureAlertItems: DataListItem[] = alerts.error
    ? [["Sync failure", "Couldn't load the failure alert"]]
    : failureAlertReviewItems({
        enabled: Boolean(failureAlert?.enabled),
        channels: failureAlert?.channels ?? [],
        canManage: true,
        members
      });

  const editButton = (section: EditSection, label: string, reason = editBlock) => (
    <Button
      variant="ghost"
      size="sm"
      aria-label={`Edit ${label}`}
      disabledReason={reason}
      onClick={() => setEditing(section)}
    >
      Edit
    </Button>
  );

  const details: DataListItem[] = [
    ["Name", sync.name],
    ["Description", sync.description || <Dash key="description" />],
    ["ID", <TruncatedValue key="id" value={sync.id} copyLabel="Copy sync ID to clipboard" />],
    ["Status", <SyncStatus key="status" sync={sync} size="md" />],
    ["Auto-sync", enabledText(sync.isAutoSyncEnabled)],
    [
      "Last synced",
      sync.lastSyncedAt ? formatDateTime(String(sync.lastSyncedAt)) : <Dash key="last" />
    ],
    ...(failure
      ? [
          [
            "Last sync error",
            <code key="error" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              {failure}
            </code>
          ] as DataListItem
        ]
      : []),
    ...(note ? [["Last sync note", note] as DataListItem] : []),
    ["Created", formatDateTime(sync.createdAt)]
  ];

  const source: DataListItem[] = [
    ["Environment", sync.environment?.name ?? <Dash key="environment" />],
    ["Path", sync.folder ? <code key="path">{sourcePathOf(sync)}</code> : <Dash key="path" />],
    ...(sync.destination === SecretSync.AzureEntraIdScim
      ? [["Secret ID", plainValueOf(options.secretId) ?? <Dash key="secret" />] as DataListItem]
      : [["Include all subfolders", enabledText(sync.includeAllSubFolders)] as DataListItem])
  ];

  const destination: DataListItem[] = [
    [
      "Platform",
      <Inline key="platform" gap={8} align="center" wrap={false}>
        <ProviderIcon icon={SECRET_SYNC_MAP[sync.destination].image} alt="" size="sm" />
        {name}
      </Inline>
    ],
    ["Connection", sync.connection.name],
    ...reviewItems(view.destinationReview(sync.destinationConfig as Record<string, unknown>))
  ];

  const initialBehavior = sync.syncOptions.initialSyncBehavior;
  const syncOptions: DataListItem[] = [
    [
      "Initial sync behavior",
      initialBehavior ? (
        <Stack key="initial" gap={2}>
          {INITIAL_SYNC_LABEL[initialBehavior](name)}
          <Meta>{initialSyncCopy(initialBehavior, name).description}</Meta>
        </Stack>
      ) : (
        <Dash key="initial" />
      )
    ],
    [
      "Key schema",
      sync.syncOptions.keySchema ? (
        <code key="schema">{sync.syncOptions.keySchema}</code>
      ) : (
        <Dash key="schema" />
      )
    ],
    ...reviewItems(view.optionsReview?.(options) ?? []),
    ["Secret deletion protection", enabledText(sync.syncOptions.disableSecretDeletion)]
  ];

  return (
    <TooltipProvider>
      <Stack gap={24}>
        <PageHeader
          breadcrumb={[{ label: "Secret syncs", href: listHref }]}
          title={sync.name}
          badges={
            <Inline gap={8} align="center" wrap={false}>
              <SyncStatus sync={sync} size="control-sm" />
              {!sync.isAutoSyncEnabled && <AutoSyncOff size="control-sm" />}
              {sync.syncOptions.disableSecretDeletion && (
                <DeletionProtected destination={sync.destination} size="control-sm" />
              )}
              <SyncJobs sync={sync} size="control-sm" />
            </Inline>
          }
          actions={
            <Inline gap={8} wrap={false}>
              <Button
                variant="outline"
                icon="sync"
                disabledReason={syncBlock}
                onClick={() => actions.triggerSync(sync)}
              >
                Trigger sync
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button layout="trigger" variant="outline" icon="more">
                    More
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <SyncMenuItems sync={sync} actions={actions} onOpen={setDialog} />
                </DropdownMenuContent>
              </DropdownMenu>
            </Inline>
          }
        />
        <DetailLayout
          asideLabel="Sync details"
          aside={
            <Card variant="framed" title="Details" action={editButton("details", "sync details")}>
              <DataList variant="props" density="compact" items={details} />
            </Card>
          }
          secondary={
            <>
              <Card
                variant="framed"
                title="Source"
                badges={
                  sourceDeleted && (
                    <Badge tone="bad" icon="alert">
                      Folder deleted
                    </Badge>
                  )
                }
                action={editButton("source", "source")}
              >
                <DataList variant="props" density="compact" items={source} />
              </Card>
              <Card
                variant="framed"
                title="Destination"
                action={editButton("destination", "destination")}
              >
                <FormProvider {...reviewForm}>
                  <DataList variant="props" density="compact" items={destination} />
                </FormProvider>
              </Card>
              <Card
                variant="framed"
                title="Sync options"
                action={editButton("options", "sync options")}
              >
                <DataList variant="props" density="compact" items={syncOptions} />
              </Card>
              <Card
                variant="framed"
                title="Failure alert"
                action={editButton(
                  "alerts",
                  "failure alert",
                  editBlock ?? (alerts.isPending ? "Loading the failure alert" : undefined)
                )}
              >
                <DataList variant="props" density="compact" items={failureAlertItems} />
              </Card>
            </>
          }
        >
          <LogsCard sync={sync} />
        </DetailLayout>
      </Stack>
      <SyncDialog
        dialog={dialog ? { kind: dialog, sync } : undefined}
        projectId={projectId}
        actions={actions}
        onClose={() => setDialog(undefined)}
        onDeleted={() => go(listHref)}
      />
      {editing && (
        <EditSyncSheet
          sync={sync}
          section={editing}
          environments={environments}
          failureAlert={failureAlert}
          failureAlertUnavailable={Boolean(alerts.error)}
          onClose={() => setEditing(undefined)}
        />
      )}
    </TooltipProvider>
  );
};

const SecretSyncDetailsByIDPageContent = () => {
  const { destination, syncId } = useParams({ from: route });
  const { orgId, projectId } = useProjectScope();
  const go = useGo();
  const { permission, isPending: permissionPending } = useProjectPermission(projectId);
  const { data: project } = useV4Adapter("projectSettings").useProject(projectId);
  const {
    data: sync,
    isPending,
    error
  } = useV4Adapter("secrets").useSecretSync(destination as SecretSync, syncId);

  if (permissionPending || (isPending && !error))
    return <Loader size="page" label="Loading secret sync" />;
  if (!permission.can(ProjectPermissionSecretSyncActions.Read, ProjectPermissionSub.SecretSyncs))
    return (
      <AccessRestricted
        missing={[
          projectPermission(
            ProjectPermissionSecretSyncActions.Read,
            ProjectPermissionSub.SecretSyncs
          )
        ]}
      />
    );
  if (!sync)
    return (
      <EmptyState
        icon="alert-c"
        title="Couldn't load this secret sync"
        description="It may have been deleted."
        actions={
          <Button variant="outline" onClick={() => go(syncsHref(orgId, projectId))}>
            Back to secret syncs
          </Button>
        }
      />
    );
  return (
    <SyncDetails
      sync={sync}
      orgId={orgId}
      projectId={projectId}
      environments={project?.environments ?? []}
    />
  );
};

export const SecretSyncDetailsByIDPage = () => (
  <>
    <PageTitle title="Secret sync" />
    <SecretSyncDetailsByIDPageContent />
  </>
);
