import { memo, type ReactNode, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge, type BadgeTone } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { RowButton, RowLink } from "@infisical/cipher/ui/row-link";
import {
  type RowActionList,
  RowActions,
  RowContextMenu,
  Table,
  TableActionsCell,
  TableActionsHead,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableRowActions
} from "@infisical/cipher/ui/table";
import { SmallText, StatusText } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { formatDistanceToNow } from "date-fns";
import {
  ActivityIcon,
  ArrowDownUpIcon,
  BanIcon,
  ClockIcon,
  FileKeyIcon,
  FolderInputIcon,
  GitBranchIcon,
  HandshakeIcon,
  ImportIcon,
  ListIcon,
  LockIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  UsersIcon,
  type LucideIcon,
  XIcon
} from "lucide-react";

import {
  ProjectPermissionActions,
  ProjectPermissionDynamicSecretActions,
  ProjectPermissionHoneyTokenActions,
  ProjectPermissionProxiedServiceActions,
  ProjectPermissionSecretFolderActions,
  ProjectPermissionSecretRotationActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { followRowLink } from "@app/helpers/rowLink";
import type { SecretRotation } from "@app/hooks/api/secretRotationsV2";
import { providerMedia } from "@app/pages/v4/components/provider-label";

import type { ScopeState } from "../../../data/secrets/contract";
import { v4Path } from "../../../links";
import { nameLabel } from "../../../shell/resource-name";
import { ResourceKindIcon } from "../../resource-kind-icon";
import { withoutDefaults } from "../../search-defaults";
import {
  environments,
  type Resource,
  type ResourceKind,
  type Secret,
  selectionKey
} from "../secrets-model";
import { DrawerMenu, RowDrawer } from "./drawer/row-drawer";
import { childPath } from "./flows/shared";
import { useOverviewAnalytics } from "./overview-analytics";
import {
  ChildSelectCell,
  ChildSelectHead,
  ExpandCell,
  RowStateBadges,
  PendingMenuItems,
  presenceOf,
  ROW_ACTION_SLOTS,
  type RowActionProps,
  type RowContext,
  type SecretManager,
  SelectCell,
  selectableKinds,
  StatusCell,
  stopRowClick,
  sameRow
} from "./overview-cells";
import type { PermissionScope } from "./row-actions/permissions";
import { canReconcile } from "./row-actions/rotation-actions";
import { SecretValue } from "./secret-row";
import { EnvironmentItems } from "./toolbar";

import styles from "./overview.module.css";

type Of<K extends ResourceKind> = Extract<Resource, { kind: K }>;

const OVERVIEW_ROUTE = v4Path(
  "/organizations/$orgId/projects/secret-management/$projectId/overview"
);

const gate = (
  ctx: RowContext,
  sub: ProjectPermissionSub,
  action: string,
  scope: PermissionScope,
  verb: string
) => ctx.writeBlock ?? ctx.blockFor?.(sub, action, scope, verb);

const gateAny = (
  ctx: RowContext,
  sub: ProjectPermissionSub,
  action: string,
  scopes: PermissionScope[],
  verb: string
) => {
  const blocks = scopes.map((scope) => gate(ctx, sub, action, scope, verb));
  return blocks.every(Boolean) ? blocks[0] : undefined;
};
const tone = (value: string): BadgeTone =>
  (
    {
      active: "ok",
      triggered: "bad",
      revoked: "soft",
      unavailable: "warn"
    } as Record<string, BadgeTone>
  )[value] ?? "soft";

function InfoHint({ text }: { text: string }) {
  return (
    <Tooltip content={text}>
      <span className={styles.hint}>
        <Icon name="info" size="var(--cipher-size-icon-caption)" label={text} />
      </span>
    </Tooltip>
  );
}

function RotationStatus({ rotation }: { rotation: Of<"rotation"> }) {
  if (rotation.status === "failed")
    return (
      <Badge reason={`Failure reason: ${rotation.statusDetails ?? "unknown"}`} tone="bad">
        <Icon icon={XIcon} />
        Rotation failed
      </Badge>
    );
  if (!rotation.autoRotation)
    return (
      <Badge tone="soft">
        <Icon icon={XIcon} />
        Auto-rotation disabled
      </Badge>
    );
  const next = rotation.nextRotationAt ? new Date(rotation.nextRotationAt) : undefined;
  const days = next ? (next.getTime() - Date.now()) / 86400000 : 0;
  return (
    <Badge tone={days >= 7 ? "info" : "warn"}>
      <Icon name="sync" />
      {days < 0 || !next ? "Rotating" : `Rotates ${formatDistanceToNow(next, { addSuffix: true })}`}
    </Badge>
  );
}

type SpecActions = { inline: RowActionList; menu?: ReactNode; menuDisabledReason?: string };
type Spec = {
  label: (entry: Resource) => ReactNode;
  details: (entry: Resource) => ReactNode;
  flag?: (entries: Resource[]) => ReactNode;
  actions: (entry: Resource, ctx: RowContext) => SpecActions;
};
const specs: Record<Exclude<ResourceKind, "secret" | "folder" | "import">, Spec> = {
  dynamic: {
    label: (entry) => entry.name,
    details: (entry) => {
      const item = entry as Of<"dynamic">;
      return (
        <>
          <Badge tone="outline">{item.provider}</Badge>
          {item.status && (
            <Badge
              reason={item.statusDetails ?? "The provider returned an error while revoking leases."}
              tone={item.status === "deleting" ? "warn" : "bad"}
            >
              <Icon icon={TriangleAlertIcon} />
              {item.status === "deleting" ? "Revoking" : "Deletion failed"}
            </Badge>
          )}
        </>
      );
    },
    flag: (entries) =>
      entries.some((entry) => entry.kind === "dynamic" && entry.status) && (
        <Badge reason="One or more dynamic secrets have issues." tone="bad">
          <Icon icon={XIcon} />
          Deletion failed
        </Badge>
      ),
    actions: (entry, ctx) => {
      const item = entry as Of<"dynamic">;
      const run = (action: "leases" | "edit" | "delete" | "force-delete") => () =>
        ctx.onAction({ kind: "dynamic", action, entry: item });
      const scope = { environment: item.environment, secretPath: item.path };
      const dynamicGate = (action: ProjectPermissionDynamicSecretActions, verb: string) =>
        gate(ctx, ProjectPermissionSub.DynamicSecrets, action, scope, verb) ??
        (item.status === "deleting" ? "Dynamic secret is being revoked" : undefined);
      const leaseBlock = dynamicGate(
        ProjectPermissionDynamicSecretActions.Lease,
        "lease this dynamic secret"
      );
      const editBlock = dynamicGate(
        ProjectPermissionDynamicSecretActions.EditRootCredential,
        "edit this dynamic secret"
      );
      const block = dynamicGate(
        ProjectPermissionDynamicSecretActions.DeleteRootCredential,
        "delete this dynamic secret"
      );
      const forceBlock =
        gate(
          ctx,
          ProjectPermissionSub.DynamicSecrets,
          ProjectPermissionDynamicSecretActions.DeleteRootCredential,
          scope,
          "delete this dynamic secret"
        ) ??
        (item.status === "failed-deletion"
          ? undefined
          : "Only a dynamic secret whose deletion failed can be force deleted");
      return {
        inline: [
          {
            label: "Leases",
            icon: FileKeyIcon,
            disabledReason: leaseBlock,
            onSelect: run("leases")
          }
        ],
        menu: (
          <>
            <DropdownMenuItem
              disabledReason={editBlock}

              onSelect={run("edit")}
            >
              <Icon name="pencil" />
              Edit
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabledReason={forceBlock}

              onSelect={run("force-delete")}
            >
              <Icon icon={XIcon} />
              Force delete
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              disabledReason={block}

              onSelect={run("delete")}
            >
              <Icon name="trash" />
              Delete
            </DropdownMenuItem>
          </>
        )
      };
    }
  },
  rotation: {
    label: (entry) => entry.name,
    details: (entry) => {
      const item = entry as Of<"rotation">;
      return (
        <>
          <Badge
            tone="outline"
            media={item.type && providerMedia("secret-rotation", item.type as SecretRotation)}
          >
            {item.provider}
          </Badge>
          {item.description && <InfoHint text={item.description} />}
          <span className={styles.push}>
            <RotationStatus rotation={item} />
          </span>
        </>
      );
    },
    flag: (entries) =>
      entries.some((entry) => entry.kind === "rotation" && entry.status === "failed") && (
        <Badge reason="One or more secrets failed to rotate." tone="bad">
          <Icon icon={XIcon} />
          Rotation failed
        </Badge>
      ),
    actions: (entry, ctx) => {
      const item = entry as Of<"rotation">;
      const run =
        (action: "validate" | "credentials" | "rotate" | "reconcile" | "edit" | "delete") => () =>
          ctx.onAction({ kind: "rotation", action, entry: item });
      const rotationGate = (action: ProjectPermissionSecretRotationActions, verb: string) =>
        gate(
          ctx,
          ProjectPermissionSub.SecretRotation,
          action,
          {
            environment: item.environment,
            secretPath: item.path,
            ...(item.connectionId ? { connectionId: item.connectionId } : {})
          },
          verb
        );
      const rotateBlock = rotationGate(
        ProjectPermissionSecretRotationActions.RotateSecrets,
        "rotate this rotation's secrets"
      );
      const validateBlock = rotationGate(
        ProjectPermissionSecretRotationActions.Read,
        "validate this rotation's credentials"
      );
      const credentialsBlock = rotationGate(
        ProjectPermissionSecretRotationActions.ReadGeneratedCredentials,
        "view this rotation's generated credentials"
      );
      const editBlock = rotationGate(
        ProjectPermissionSecretRotationActions.Edit,
        "edit this rotation"
      );
      const block = rotationGate(
        ProjectPermissionSecretRotationActions.Delete,
        "delete this rotation"
      );
      const reconcileBlock =
        rotationGate(ProjectPermissionSecretRotationActions.Edit, "reconcile this rotation") ??
        (canReconcile(item)
          ? undefined
          : "Only local account rotations that log in as the target can be reconciled");
      return {
        inline: [
          {
            label: "Rotate secret",
            icon: "sync",
            disabledReason: rotateBlock,
            onSelect: run("rotate")
          }
        ],
        menu: (
          <>
            <DropdownMenuItem
              disabledReason={validateBlock}

              onSelect={run("validate")}
            >
              <Icon icon={ActivityIcon} />
              Validate credentials
            </DropdownMenuItem>
            <DropdownMenuItem
              disabledReason={credentialsBlock}

              onSelect={run("credentials")}
            >
              <Icon name="eye" />
              View generated credentials
            </DropdownMenuItem>
            <DropdownMenuItem
              disabledReason={reconcileBlock}

              onSelect={run("reconcile")}
            >
              <Icon icon={HandshakeIcon} />
              Reconcile secret
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabledReason={editBlock}

              onSelect={run("edit")}
            >
              <Icon name="pencil" />
              Edit
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabledReason={block}

              onSelect={run("delete")}
            >
              <Icon name="trash" />
              Delete
            </DropdownMenuItem>
          </>
        )
      };
    }
  },
  honey: {
    label: (entry) => entry.name,
    details: (entry) => {
      const item = entry as Of<"honey">;
      return (
        <>
          <Badge tone="outline" media={item.type && providerMedia("honey-token", item.type)}>
            {item.provider} honey token
          </Badge>
          {item.mappedKeys.length > 0 && (
            <InfoHint text={`Mapped secrets: ${item.mappedKeys.join(", ")}`} />
          )}
          <span className={styles.push}>
            <Badge tone={tone(item.status)}>
              {item.status.charAt(0).toUpperCase() + item.status.slice(1)}
            </Badge>
          </span>
        </>
      );
    },
    actions: (entry, ctx) => {
      const item = entry as Of<"honey">;
      const run = (action: "details" | "edit" | "revoke" | "delete") => () =>
        ctx.onAction({ kind: "honey", action, entry: item });
      const honeyGate = (action: ProjectPermissionHoneyTokenActions, verb: string) =>
        item.status === "revoked"
          ? "Revoked honey tokens cannot be edited"
          : gate(
              ctx,
              ProjectPermissionSub.HoneyTokens,
              action,
              { environment: item.environment, secretPath: item.path },
              verb
            );
      const block = honeyGate(ProjectPermissionHoneyTokenActions.Edit, "edit this honey token");
      const revokeBlock = honeyGate(
        ProjectPermissionHoneyTokenActions.Revoke,
        "revoke this honey token"
      );
      const deleteBlock = gate(
        ctx,
        ProjectPermissionSub.HoneyTokens,
        ProjectPermissionHoneyTokenActions.Revoke,
        { environment: item.environment, secretPath: item.path },
        "delete this honey token"
      );
      return {
        inline: [],
        menu: (
          <>
            <DropdownMenuItem onSelect={run("details")}>
              <Icon icon={ListIcon} />
              View details
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabledReason={block} onSelect={run("edit")}>
              <Icon name="pencil" />
              Edit
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {item.status === "revoked" ? (
              <DropdownMenuItem
                disabledReason={deleteBlock}
                variant="destructive"
                onSelect={run("delete")}
              >
                <Icon name="trash" />
                Delete
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                disabledReason={revokeBlock}
                variant="destructive"
                onSelect={run("revoke")}
              >
                <Icon name="alert" />
                Revoke
              </DropdownMenuItem>
            )}
          </>
        )
      };
    }
  },
  proxy: {
    label: (entry) => entry.name,
    details: (entry) => {
      const item = entry as Of<"proxy">;
      return (
        <>
          <span className={styles.subtle} title={item.host}>
            {item.host}
          </span>
          <span className={styles.push}>
            {!item.enabled && (
              <Badge tone="outline">
                <Icon icon={BanIcon} />
                Disabled
              </Badge>
            )}
            {item.lastUsedAt && (
              <Tooltip content={new Date(item.lastUsedAt).toLocaleString("en-US")}>
                <span className={styles.subtle}>
                  Used {formatDistanceToNow(new Date(item.lastUsedAt), { addSuffix: true })}
                </span>
              </Tooltip>
            )}
          </span>
        </>
      );
    },
    actions: (entry, ctx) => {
      const item = entry as Of<"proxy">;
      const run = (action: "edit" | "delete") => () =>
        ctx.onAction({ kind: "proxy", action, entry: item });
      const proxyGate = (action: ProjectPermissionProxiedServiceActions, verb: string) =>
        gate(
          ctx,
          ProjectPermissionSub.ProxiedServices,
          action,
          { environment: item.environment, secretPath: item.path },
          verb
        );
      const editBlock = proxyGate(
        ProjectPermissionProxiedServiceActions.Edit,
        "edit this proxied service"
      );
      const deleteBlock = proxyGate(
        ProjectPermissionProxiedServiceActions.Delete,
        "delete this proxied service"
      );
      return {
        inline: [],
        menu: (
          <>
            <DropdownMenuItem
              disabledReason={editBlock}

              onSelect={run("edit")}
            >
              <Icon name="pencil" />
              Edit
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabledReason={deleteBlock}

              onSelect={run("delete")}
            >
              <Icon name="trash" />
              Delete
            </DropdownMenuItem>
          </>
        )
      };
    }
  }
};

function EnvironmentTable({
  ctx,
  label,
  entries,
  render,
  actions,
  valueHeader
}: {
  ctx: RowContext;
  label: string;
  entries: Resource[];
  render: (entry: Resource) => ReactNode;
  actions: (entry: Resource) => RowActionProps;
  valueHeader?: ReactNode;
}) {
  return (
    <TableRow className={styles.nestedRow}>
      <TableCell pin="viewport" colSpan={ctx.columns.length + 3} className={styles.nestedCell}>
        <Table className={styles.nestedTable}>
          <TableHeader>
            <TableRow>
              <ChildSelectHead resources={entries} label={label} ctx={ctx} />
              <TableHead className={styles.envName}>Environment</TableHead>
              <TableHead>{valueHeader}</TableHead>
              <TableActionsHead slots={ROW_ACTION_SLOTS} />
            </TableRow>
          </TableHeader>
          <TableBody>
            {ctx.environments
              .filter((environment) =>
                entries.some((entry) => entry.environment === environment.value)
              )
              .map((environment) => {
                const entry = entries.find((item) => item.environment === environment.value)!;
                const rowActions = actions(entry);
                return (
                  <RowContextMenu key={environment.value} {...rowActions}>
                    <TableRow className={styles.row}>
                      <ChildSelectCell
                        resource={entry}
                        label={`${label} in ${environment.label}`}
                        ctx={ctx}
                      />
                      <TableCell className={styles.envName}>
                        <Badge tone="outline">{environment.label}</Badge>
                      </TableCell>
                      <TableCell className={styles.nameCell}>{render(entry)}</TableCell>
                      <TableActionsCell slots={ROW_ACTION_SLOTS}>
                        <RowActions lazy {...rowActions} />
                      </TableActionsCell>
                    </TableRow>
                  </RowContextMenu>
                );
              })}
          </TableBody>
        </Table>
      </TableCell>
    </TableRow>
  );
}

function KindRowView({
  kind,
  rowKey,
  entries,
  ctx
}: {
  kind: keyof typeof specs;
  rowKey: string;
  entries: Resource[];
  ctx: RowContext;
}) {
  const expanded = ctx.expanded.includes(rowKey);
  const setExpanded = (open: boolean) => ctx.onExpand(rowKey, open);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const spec = specs[kind];
  const first = entries[0];
  const line = (entry: Resource, withName: boolean) => (
    <div className={styles.nameLine}>
      {withName && <span className={styles.truncate}>{spec.label(entry)}</span>}
      <span className={styles.nameDetails}>
        {withName && <RowStateBadges rowKey={rowKey} ctx={ctx} />}
        {spec.details(entry)}
      </span>
    </div>
  );
  const actions = (entry: Resource): RowActionProps => ({
    label: ctx.single
      ? entry.name
      : `${entry.name} in ${environments.find((environment) => environment.value === entry.environment)?.label ?? entry.environment}`,
    ...spec.actions(entry, ctx)
  });
  if (ctx.mobile)
    return (
      <>
        <TableRow data-recent={ctx.recent.includes(rowKey) || undefined} className={styles.row}>
          <SelectCell
            kind={kind}
            keys={entries.map(selectionKey)}
            label={first.name}
            ctx={ctx}
            selectable={selectableKinds.includes(kind)}
          />
          <TableCell className={styles.nameCell}>
            <div className={styles.nameLine}>
              <RowButton glyph={false} onClick={() => setDrawerOpen(true)}>
                {first.name}
              </RowButton>
              <span className={styles.mobileMarks}>
                {spec.flag?.(entries)}
                <RowStateBadges rowKey={rowKey} ctx={ctx} />
              </span>
            </div>
          </TableCell>
        </TableRow>
        {drawerOpen && (
          <RowDrawer title={first.name} onClose={() => setDrawerOpen(false)}>
            <Stack gap={16}>
              {ctx.environments.flatMap((environment) =>
                entries
                  .filter((entry) => entry.environment === environment.value)
                  .map((entry) => (
                    <div key={entry.id} className={styles.kindEntry}>
                      <div className={styles.drawerDetails}>
                        <Badge tone="outline">{environment.label}</Badge>
                        {spec.details(entry)}
                      </div>
                      <RowActions {...actions(entry)} />
                    </div>
                  ))
              )}
            </Stack>
          </RowDrawer>
        )}
      </>
    );
  if (ctx.single) {
    const rowActions = actions(first);
    return (
      <RowContextMenu {...rowActions}>
        <TableRow data-recent={ctx.recent.includes(rowKey) || undefined} className={styles.row}>
          <SelectCell
            kind={kind}
            keys={[selectionKey(first)]}
            label={first.name}
            ctx={ctx}
            selectable={selectableKinds.includes(kind)}
          />
          <TableCell
            pin="start"
            pinOffset="var(--cipher-size-row)"
            colSpan={2}
            className={styles.nameCell}
          >
            {line(first, true)}
          </TableCell>
          <TableActionsCell slots={ROW_ACTION_SLOTS}>
            <RowActions lazy {...rowActions} />
          </TableActionsCell>
        </TableRow>
      </RowContextMenu>
    );
  }
  return (
    <>
      <TableRow
        data-recent={ctx.recent.includes(rowKey) || undefined}
        className={styles.row}
        data-expanded={expanded || undefined}
        data-has-selection={
          entries.some((entry) => ctx.selected.includes(selectionKey(entry))) || undefined
        }
        onClick={() => setExpanded(!expanded)}
      >
        <ExpandCell
          expanded={expanded}
          label={first.name}
          onToggle={() => setExpanded(!expanded)}
          kind={kind}
        />
        <TableCell pin="start" pinOffset="var(--cipher-size-row)" className={styles.nameCell}>
          <div className={styles.nameLine}>
            <span className={styles.name} title={first.name}>
              {first.name}
            </span>
            {!expanded && <span className={styles.push}>{spec.flag?.(entries)}</span>}
          </div>
        </TableCell>
        {ctx.columns.map((environment) =>
          expanded ? (
            <TableCell key={environment.value} />
          ) : (
            <StatusCell key={environment.value} status={presenceOf(entries, environment.value)} />
          )
        )}
        <TableActionsCell slots={ctx.narrow ? 1 : ROW_ACTION_SLOTS} />
      </TableRow>
      {expanded && (
        <EnvironmentTable
          ctx={ctx}
          label={first.name}
          entries={entries}
          render={(entry) => line(entry, false)}
          actions={actions}
        />
      )}
    </>
  );
}

function MissingFolderCell({
  environment,
  block,
  onOpen
}: {
  environment: { value: string; label: string };
  block?: string;
  onOpen: () => void;
}) {
  const label = `Create folder in ${environment.label}`;
  const trigger = (
    <Button
      variant="ghost"
      size="icon-xs"
      iconOnly
      icon="plus"
      className={styles.cellCreate}
      disabledReason={block}
      onClick={(event) => {
        stopRowClick(event);
        onOpen();
      }}
    >
      {label}
    </Button>
  );
  return (
    <StatusCell
      status="missing"
      markAction={block ? trigger : <Tooltip content={label}>{trigger}</Tooltip>}
    />
  );
}

function FolderRowView({
  rowKey,
  entries,
  ctx,
  secretPath,
  onEdit,
  onDelete,
  onCreateIn
}: {
  rowKey: string;
  entries: Of<"folder">[];
  ctx: RowContext;
  secretPath: string;
  onEdit: (folder: Of<"folder">) => void;
  onDelete: (folder: Of<"folder">) => void;
  onCreateIn?: (folder: Of<"folder">, environment: string) => void;
}) {
  const overviewAnalytics = useOverviewAnalytics();
  const first = entries[0];
  const folderScopes = entries.map((entry) => ({
    environment: entry.environment,
    secretPath: `${entry.path.replace(/\/$/, "")}/${entry.name}`
  }));
  const folderGate = (action: string, verb: string) =>
    gateAny(ctx, ProjectPermissionSub.SecretFolders, action, folderScopes, verb);
  const editBlock = folderGate(ProjectPermissionActions.Edit, "edit this folder");
  const deleteBlock = folderGate(ProjectPermissionActions.Delete, "delete this folder");
  const accessBlock = folderGate(
    ProjectPermissionSecretFolderActions.ManageAccess,
    "manage access to this folder"
  );
  const byEnvironment = ctx.environments.flatMap(
    (environment) => entries.find((entry) => entry.environment === environment.value) ?? []
  );
  const accessEnvironments = ctx.environments.filter((environment) =>
    byEnvironment.some((entry) => entry.environment === environment.value)
  );
  const manageAccess = (environment: string) =>
    ctx.onAction({
      kind: "folder",
      action: "access",
      environment,
      secretPath: childPath(first.path, first.name)
    });
  const rowActions: RowActionProps = {
    label: first.name,
    inline: [
      accessEnvironments.length > 1
        ? {
            label: "Manage access",
            icon: UsersIcon,
            disabledReason: accessBlock,
            menu: (
              <EnvironmentItems
                environments={accessEnvironments}
                blockOf={(environment) =>
                  gate(
                    ctx,
                    ProjectPermissionSub.SecretFolders,
                    ProjectPermissionSecretFolderActions.ManageAccess,
                    { environment, secretPath: childPath(first.path, first.name) },
                    "manage access to this folder"
                  )
                }
                onSelect={(environment) => manageAccess(environment.value)}
              />
            )
          }
        : {
            label: "Manage access",
            icon: UsersIcon,
            disabledReason: accessBlock,
            onSelect: () => manageAccess((byEnvironment[0] ?? first).environment)
          }
    ],
    menu: (
      <>
        <PendingMenuItems id={first.id} ctx={ctx} />
        <DropdownMenuItem
          disabledReason={editBlock}

          onSelect={() => ctx.onAction({ kind: "folder", action: "move", entry: first, entries })}
        >
          <Icon icon={FolderInputIcon} />
          Move folder
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabledReason={editBlock}

          onSelect={() => onEdit(first)}
        >
          <Icon name="pencil" />
          Edit folder
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabledReason={deleteBlock}

          onSelect={() => onDelete(first)}
        >
          <Icon name="trash" />
          Delete folder
        </DropdownMenuItem>
      </>
    )
  };
  return (
    <RowContextMenu {...rowActions}>
      <TableRow
        data-recent={ctx.recent.includes(rowKey) || undefined}
        data-pending={ctx.pending?.[first.id]}
        className={styles.row}
        onClick={followRowLink}
        onAuxClick={followRowLink}
      >
        <SelectCell
          kind="folder"
          keys={entries.map(selectionKey)}
          label={first.name}
          ctx={ctx}
          selectable
        />
        <TableCell
          pin={ctx.mobile ? undefined : "start"}
          pinOffset="var(--cipher-size-row)"
          colSpan={ctx.single && !ctx.mobile ? 2 : undefined}
          className={styles.nameCell}
        >
          <div className={styles.nameLine}>
            <RowLink
              link={{
                from: OVERVIEW_ROUTE,
                to: ".",
                search: (previous) =>
                  withoutDefaults(
                    { ...previous, secretPath, search: "" },
                    { secretPath: "/", search: "", environments: [] }
                  )
              }}
              className={styles.folderLink}
              onClick={() =>
                overviewAnalytics.interaction({
                  action: "folder-navigation",
                  source: "row",
                  resourceType: "folder"
                })
              }
            >
              {first.name}
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "var(--cipher-space-8)",
                  marginInlineStart: "var(--cipher-space-8)",
                  verticalAlign: "middle"
                }}
              >
                {first.description && <InfoHint text={first.description} />}
                <RowStateBadges rowKey={rowKey} resource={first} ctx={ctx} />
              </span>
            </RowLink>
          </div>
        </TableCell>
        {!ctx.single &&
          !ctx.mobile &&
          ctx.columns.map((environment) => {
            const status = presenceOf(entries, environment.value);
            return status === "missing" && onCreateIn ? (
              <MissingFolderCell
                key={environment.value}
                environment={environment}
                block={gate(
                  ctx,
                  ProjectPermissionSub.SecretFolders,
                  ProjectPermissionActions.Create,
                  { environment: environment.value, secretPath: first.path },
                  "create folders here"
                )}
                onOpen={() => onCreateIn(first, environment.value)}
              />
            ) : (
              <StatusCell key={environment.value} status={status} />
            );
          })}
        {!ctx.mobile && (
          <TableActionsCell slots={ctx.narrow ? 1 : ROW_ACTION_SLOTS} onClick={stopRowClick}>
            <RowActions lazy folded={ctx.narrow} {...rowActions} />
          </TableActionsCell>
        )}
      </TableRow>
    </RowContextMenu>
  );
}

const environmentLabel = (slug: string) =>
  environments.find((option) => option.value === slug)?.label ?? slug;

const sourceLabelOf = (entry: Of<"import">) =>
  `${environmentLabel(entry.source.environment)} ${entry.source.path}`;

const secretCount = (count: number) =>
  `${count.toLocaleString()} ${count === 1 ? "secret" : "secrets"}`;

const replicationOf = (entry: Of<"import">, count?: number, single = false) => {
  const from = count === undefined ? "" : ` ${secretCount(count)} from ${sourceLabelOf(entry)}.`;
  if (entry.replicationRunning)
    return {
      tone: "neutral" as const,
      loading: true,
      label: "Syncing",
      reason: `Replicating secrets from ${sourceLabelOf(entry)}.`
    };
  if (entry.replicationStatus === "pending" || !entry.lastReplicated)
    return {
      tone: "neutral" as const,
      icon: ClockIcon,
      label: "Pending",
      reason: "Waiting for the first replication."
    };
  const when = formatDistanceToNow(new Date(entry.lastReplicated), { addSuffix: true });
  if (entry.replicationStatus === "failed")
    return {
      tone: "bad" as const,
      icon: TriangleAlertIcon,
      label: "Sync failed",
      short: "Failed",
      reason: `Replication failed ${when}. ${entry.replicationDetails ?? "No reason was recorded."} ${single ? "Resync to try again." : `Resync from the ${environmentLabel(entry.environment)} view.`}`
    };
  return {
    tone: "ok" as const,
    icon: RefreshCwIcon,
    label: "Synced",
    count,
    reason: `Replicated ${when}.${from}`
  };
};

type FlagStatus = {
  tone: "neutral" | "ok" | "warn" | "bad";
  icon?: LucideIcon;
  loading?: boolean;
  label: string;
  short?: string;
  reason?: string;
};

function FlagText({ status }: { status: FlagStatus }) {
  return (
    <div className={styles.flagFit}>
      <StatusText
        size="sm"
        tone={status.tone}
        icon={status.icon}
        loading={status.loading}
        reason={status.reason}
        className={styles.flagStatus}
        data-label={status.short ? "long" : undefined}
      >
        {status.short ? (
          <>
            <span className={styles.flagLong}>{status.label}</span>
            <span className={styles.flagShort}>{status.short}</span>
          </>
        ) : (
          status.label
        )}
      </StatusText>
    </div>
  );
}

function CountText({
  count,
  reason,
  status
}: {
  count?: number;
  reason?: string;
  status?: FlagStatus;
}) {
  return (
    <StatusText
      size="sm"
      tone={status?.tone}
      icon={status?.icon ?? ImportIcon}
      className={styles.importCount}
      loading={count === undefined}
      reason={reason}
    >
      {count === undefined ? (
        ""
      ) : (
        <span className={styles.importCountFit}>
          <span className={styles.importCountNumber}>{count.toLocaleString()}</span>
          <span>{`\u00a0${count === 1 ? "secret" : "secrets"}`}</span>
        </span>
      )}
    </StatusText>
  );
}

export type ImportSource = {
  secrets: (entry: Of<"import">) => Secret[];
  state: (entry: Of<"import">) => ScopeState;
  missing: (entry: Of<"import">) => boolean;
  ownKeys: (entry: Of<"import">) => Set<string>;
};

type ImportRequests = NonNullable<RowContext["importRequests"]>[string];

function ImportRequestsLink({
  requests,
  importPath
}: {
  requests: ImportRequests;
  importPath: string;
}) {
  const label = `${requests.count} change request${requests.count === 1 ? "" : "s"} pending approval`;
  return (
    <Tooltip content={label}>
      <Button
        variant="ghost"
        size="icon-row"
        icon="inbox"
        iconOnly
        asChild
        className={styles.importRequests}
      >
        <a href={requests.href} onClick={stopRowClick}>
          {`${label} for secret import ${importPath}`}
        </a>
      </Button>
    </Tooltip>
  );
}

function ImportEnvCell({
  entry,
  source,
  requests
}: {
  entry?: Of<"import">;
  source: ImportSource;
  requests?: ImportRequests;
}) {
  if (!entry) return <StatusCell status="missing" />;
  const status = ((): FlagStatus | { count?: number; reason?: string; synced?: FlagStatus } => {
    if (source.missing(entry))
      return {
        tone: "warn",
        icon: TriangleAlertIcon,
        label: "Source missing",
        short: "Missing",
        reason: `${sourceLabelOf(entry)} no longer exists, so this import adds no secrets.`
      };
    if (entry.revoked)
      return {
        tone: "warn",
        icon: BanIcon,
        label: "Revoked",
        reason: `${entry.sourceProjectName ?? "The source project"} revoked access to these secrets.`
      };
    const state = source.state(entry);
    const names =
      state === "loaded" ? new Set(source.secrets(entry).map((secret) => secret.name)) : undefined;
    const total = names?.size;
    if (entry.replicated) {
      const replication = replicationOf(entry, total);
      return replication.count === undefined
        ? replication
        : { count: replication.count, reason: replication.reason, synced: replication };
    }
    if (state === "failed")
      return {
        tone: "bad",
        icon: TriangleAlertIcon,
        label: "Can\u2019t load",
        short: "Error",
        reason: "Couldn't load the secrets in this folder."
      };
    const ownKeys = names && source.ownKeys(entry);
    const listed = names && [...names].filter((name) => !ownKeys?.has(name)).length;
    // The backend count sees every override in this folder but not the value permission filter, and the listed
    // count is the reverse, so each can only be too high.
    const count =
      listed !== undefined && entry.importedCount !== undefined
        ? Math.min(listed, entry.importedCount)
        : (listed ?? entry.importedCount);
    return {
      count,
      reason:
        count === undefined
          ? undefined
          : `${secretCount(count)} from ${sourceLabelOf(entry)}.${total !== undefined && total > count ? ` ${total - count} overridden in this folder.` : ""}`
    };
  })();
  const content =
    "label" in status ? (
      <FlagText status={status} />
    ) : (
      <CountText count={status.count} reason={status.reason} status={status.synced} />
    );
  return (
    <TableCell className={styles.importCell}>
      {requests && !entry.revoked ? (
        <div className={styles.importStatusLine}>
          {content}
          <ImportRequestsLink requests={requests} importPath={entry.source.path} />
        </div>
      ) : (
        content
      )}
    </TableCell>
  );
}

const IMPORT_OVERRIDE_LABEL = "Overridden";

function SourceKeyCell({ destinations }: { destinations: string[] }) {
  if (!destinations.length) return <StatusCell status="missing" />;
  return <StatusCell status="source" label={`Source for ${destinations.join(", ")}`} />;
}

function ImportedKeyCell({
  entry,
  name,
  source
}: {
  entry?: Of<"import">;
  name: string;
  source: ImportSource;
}) {
  const imported =
    entry && !entry.revoked && source.secrets(entry).some((secret) => secret.name === name);
  if (!imported) return <StatusCell status="missing" />;
  if (!source.ownKeys(entry).has(name))
    return <StatusCell status="present" label="Imported into environment" />;
  return (
    <TableCell className={styles.importCell}>
      <FlagText
        status={{
          tone: "neutral",
          icon: GitBranchIcon,
          label: IMPORT_OVERRIDE_LABEL,
          reason: `${environmentLabel(entry.environment)} sets its own ${name}, so this value is not used there.`
        }}
      />
    </TableCell>
  );
}

export const DUPLICATE_KEY_REASON =
  "Another secret in this folder has the same key, so this value can't be shown.";

function ImportedValue({
  secret,
  overriddenBy,
  visible
}: {
  secret: Secret;
  overriddenBy?: string;
  visible: boolean;
}) {
  const blocked = ((): FlagStatus | undefined => {
    if (overriddenBy)
      return {
        tone: "neutral",
        icon: GitBranchIcon,
        label: IMPORT_OVERRIDE_LABEL,
        reason: `Using ${secret.name} from ${overriddenBy}.`
      };
    if (secret.value.status === "unreadable")
      return {
        tone: "neutral",
        icon: LockIcon,
        label: "No access",
        reason: "You do not have access to view the current value."
      };
    if (secret.value.status === "failed")
      return secret.value.message === DUPLICATE_KEY_REASON
        ? {
            tone: "warn",
            icon: TriangleAlertIcon,
            label: "Duplicate key",
            reason: DUPLICATE_KEY_REASON
          }
        : {
            tone: "bad",
            icon: TriangleAlertIcon,
            label: "Unavailable",
            reason: secret.value.message
          };
    return undefined;
  })();
  if (!blocked) return <SecretValue secret={secret} visible={visible} />;
  return <FlagText status={blocked} />;
}

const pendingRequestsText = ({ count }: ImportRequests) =>
  `There ${count === 1 ? "is 1 change request" : `are ${count} change requests`} pending for this import.`;

const EMPTY_IMPORT_MESSAGES: Record<ScopeState, string> = {
  loading: "Loading secrets…",
  failed: "Couldn't load the secrets in this folder.",
  loaded: "No secrets in this folder."
};

function ImportDrawer({
  entries,
  ctx,
  source,
  title,
  origin,
  actions,
  onClose
}: {
  entries: Of<"import">[];
  ctx: RowContext;
  source: ImportSource;
  title: string;
  origin: string;
  actions?: ReactNode;
  onClose: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const hasSecrets = entries.some((entry) => !entry.revoked && source.secrets(entry).length > 0);
  return (
    <RowDrawer
      title={title}
      actions={
        <>
          {hasSecrets && (
            <Button
              variant="ghost"
              size="sm"
              icon={revealed ? "eye-off" : "eye"}
              onClick={() => setRevealed(!revealed)}
            >
              {revealed ? "Hide values" : "Reveal values"}
            </Button>
          )}
          {actions}
        </>
      }
      onClose={onClose}
    >
      <Stack gap={16}>
        <SmallText muted>{origin}</SmallText>
        {entries.map((entry) => {
          const secrets = entry.revoked ? [] : source.secrets(entry);
          const ownKeys = source.ownKeys(entry);
          const requests = entry.revoked ? undefined : ctx.importRequests?.[entry.id];
          const waiting = Boolean(requests) && !secrets.length && source.state(entry) === "loaded";
          let empty: string | undefined;
          if (entry.revoked)
            empty = "Access to this source was revoked, so its secrets are not shown.";
          else if (source.missing(entry))
            empty = `${sourceLabelOf(entry)} no longer exists, so this import adds no secrets.`;
          else if (!secrets.length && !waiting) empty = EMPTY_IMPORT_MESSAGES[source.state(entry)];
          return (
            <div key={entry.id} className={styles.drawerEntry}>
              {!ctx.single && (
                <Inline gap={8}>
                  <Badge tone="outline">{environmentLabel(entry.environment)}</Badge>
                </Inline>
              )}
              {requests && (
                <Alert
                  tone="info"
                  title={waiting ? "Waiting on approval" : "Pending approval"}
                  actions={
                    <Button variant="outline" size="xs" asChild>
                      <a href={requests.href}>Review requests</a>
                    </Button>
                  }
                >
                  {`${pendingRequestsText(requests)}${waiting ? " Its secrets appear here once it's approved." : ""}`}
                </Alert>
              )}
              {empty && <SmallText muted>{empty}</SmallText>}
              {secrets.length > 0 && (
                <dl className={styles.importedList}>
                  {secrets.map((secret) => (
                    <div key={secret.id}>
                      <dt>{secret.name}</dt>
                      <dd>
                        <ImportedValue
                          secret={secret}
                          overriddenBy={
                            ownKeys.has(secret.name)
                              ? `${environmentLabel(entry.environment)} ${entry.path}`
                              : undefined
                          }
                          visible={revealed}
                        />
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          );
        })}
      </Stack>
    </RowDrawer>
  );
}

export function ImportRow({
  rowKey,
  entries,
  ctx,
  source,
  projectId,
  revealAll
}: {
  rowKey: string;
  entries: Of<"import">[];
  ctx: RowContext;
  source: ImportSource;
  projectId: string;
  revealAll: boolean;
}) {
  const expanded = ctx.expanded.includes(rowKey);
  const setExpanded = (open: boolean) => ctx.onExpand(rowKey, open);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const first = entries[0];
  const crossProject = first.source.project !== projectId;
  const sourceProject = nameLabel(
    { id: first.source.project, name: first.sourceProjectName, pending: false },
    "project"
  );
  const sourceEnvironment =
    environments.find((environment) => environment.value === first.source.environment)?.label ??
    first.source.environment;
  const label = (
    <>
      <span className={`${styles.importLabel} ${styles.importWide}`}>
        {crossProject && <Badge tone="warn">{sourceProject}</Badge>}
        <Badge tone="outline">
          <Icon name="layers" />
          {sourceEnvironment}
        </Badge>
        <Icon name="folder" size="var(--cipher-size-icon-small)" />
        <span className={styles.truncate}>{first.source.path}</span>
      </span>
      <span className={`${styles.importLabel} ${styles.importNarrow}`}>
        <span className={styles.truncate}>{first.source.path}</span>
        <span className={styles.nameDetails}>
          <span className={styles.subtle}>
            {crossProject && <>{sourceProject} </>}
            {sourceEnvironment}
          </span>
        </span>
      </span>
    </>
  );
  const replication = (entry: Of<"import">) => {
    if (!entry.replicated) return null;
    const status = replicationOf(entry, undefined, true);
    return (
      <StatusText
        size="sm"
        tone={status.tone}
        icon={status.icon}
        loading={status.loading}
        reason={status.reason}
      >
        {status.label}
      </StatusText>
    );
  };
  const importGate = (entry: Of<"import">, action: ProjectPermissionActions, verb: string) =>
    gate(
      ctx,
      ProjectPermissionSub.SecretImports,
      action,
      { environment: entry.environment, secretPath: entry.path },
      verb
    );
  const resyncBlock = (entry: Of<"import">) =>
    importGate(entry, ProjectPermissionActions.Edit, "resync this secret import") ??
    (entry.replicated ? undefined : "Only replicated imports resync");
  const deleteBlock = (entry: Of<"import">) =>
    importGate(entry, ProjectPermissionActions.Delete, "remove this secret import");
  const reorderBlock = importGate(first, ProjectPermissionActions.Edit, "reorder secret imports");
  const rowActions: RowActionProps = {
    label: `secret import ${first.source.path}`,
    menu: ctx.single ? (
      <>
        <DropdownMenuItem
          disabledReason={reorderBlock}

          onSelect={() => ctx.onAction({ kind: "import", action: "reorder", entry: first })}
        >
          <Icon icon={ArrowDownUpIcon} />
          Reorder imports
        </DropdownMenuItem>
        <DropdownMenuItem
          disabledReason={resyncBlock(first)}

          onSelect={() => ctx.onAction({ kind: "import", action: "resync", entry: first })}
        >
          <Icon name="sync" />
          Resync
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabledReason={deleteBlock(first)}

          onSelect={() => ctx.onAction({ kind: "import", action: "delete", entry: first })}
        >
          <Icon name="trash" />
          Delete
        </DropdownMenuItem>
      </>
    ) : undefined
  };
  const keys = expanded && !first.revoked ? source.secrets(first) : [];
  const ownKeys = ctx.single && keys.length > 0 ? source.ownKeys(first) : new Set<string>();
  const requests = ctx.single && !first.revoked ? ctx.importRequests?.[first.id] : undefined;
  const isWaitingOnApproval =
    Boolean(requests) && keys.length === 0 && source.state(first) === "loaded";
  const emptyMessage =
    keys.length === 0 && !isWaitingOnApproval
      ? EMPTY_IMPORT_MESSAGES[source.state(first)]
      : undefined;
  const entryAt = (environment: string) =>
    entries.find((entry) => entry.environment === environment);
  const readable = entries.filter((entry) => !entry.revoked);
  const importedKeys =
    !ctx.single && expanded
      ? [
          ...new Set(
            readable.flatMap((entry) => source.secrets(entry).map((secret) => secret.name))
          )
        ]
      : [];
  const sourceColumn =
    !crossProject && first.source.path === first.path ? first.source.environment : undefined;
  const multiEmpty = readable.length
    ? EMPTY_IMPORT_MESSAGES[source.state(readable[0])]
    : "Access to this source was revoked, so its secrets are not shown.";
  if (ctx.mobile)
    return (
      <>
        <TableRow data-recent={ctx.recent.includes(rowKey) || undefined} className={styles.row}>
          <SelectCell
            kind="import"
            keys={[]}
            label={first.source.path}
            ctx={ctx}
            selectable={false}
          />
          <TableCell className={styles.nameCell}>
            <div className={styles.nameLine}>
              <RowButton
                glyph={false}
                onClick={() => {
                  setExpanded(true);
                  setDrawerOpen(true);
                }}
              >
                {first.source.path}
              </RowButton>
              <span className={styles.mobileMarks}>
                {first.revoked ? <Badge tone="warn">Revoked</Badge> : replication(first)}
                <Badge tone="outline">{first.source.environment}</Badge>
                <RowStateBadges rowKey={rowKey} ctx={ctx} />
              </span>
            </div>
          </TableCell>
        </TableRow>
        {drawerOpen && (
          <ImportDrawer
            entries={entries}
            ctx={ctx}
            source={source}
            title={first.source.path}
            origin={`From ${sourceEnvironment}${crossProject ? ` in ${first.sourceProjectName ?? first.source.project}` : ""}`}
            actions={
              rowActions.menu && <DrawerMenu label={rowActions.label}>{rowActions.menu}</DrawerMenu>
            }
            onClose={() => {
              setExpanded(false);
              setDrawerOpen(false);
            }}
          />
        )}
      </>
    );
  return (
    <>
      <RowContextMenu {...rowActions}>
        <TableRow
          data-recent={ctx.recent.includes(rowKey) || undefined}
          className={styles.row}
          data-expanded={expanded || undefined}
          onClick={() => setExpanded(!expanded)}
        >
          <ExpandCell
            expanded={expanded}
            label={`secret import ${first.source.path}`}
            onToggle={() => setExpanded(!expanded)}
          />
          <TableCell
            pin="start"
            pinOffset="var(--cipher-size-row)"
            colSpan={ctx.single ? 2 : undefined}
            className={styles.nameCell}
          >
            <div className={`${styles.nameLine} ${styles.importLine}`}>
              <span className={styles.nameKind}>
                <ResourceKindIcon kind="import" />
              </span>
              {label}
              <RowStateBadges rowKey={rowKey} ctx={ctx} />
              {ctx.single && (first.revoked || first.replicated) && (
                <span className={styles.push}>
                  {first.revoked && (
                    <StatusText
                      size="sm"
                      tone="warn"
                      icon={BanIcon}
                      reason={`${first.sourceProjectName ?? "The source project"} revoked access to these secrets.`}
                    >
                      Revoked
                    </StatusText>
                  )}
                  {replication(first)}
                </span>
              )}
            </div>
          </TableCell>
          {!ctx.single &&
            ctx.columns.map((environment) => {
              const entry = entryAt(environment.value);
              return (
                <ImportEnvCell
                  key={environment.value}
                  entry={entry}
                  source={source}
                  requests={entry && ctx.importRequests?.[entry.id]}
                />
              );
            })}
          <TableActionsCell slots={ctx.narrow ? 1 : ROW_ACTION_SLOTS} onClick={stopRowClick}>
            {ctx.single && (
              <TableRowActions>
                {requests && (
                  <ImportRequestsLink requests={requests} importPath={first.source.path} />
                )}
                <RowActions lazy {...rowActions} />
              </TableRowActions>
            )}
          </TableActionsCell>
        </TableRow>
      </RowContextMenu>
      {requests && expanded && (
        <TableRow className={styles.importedRow}>
          <TableCell pin="start" selection divider={false} />
          <TableCell colSpan={3} className={styles.importAlertCell}>
            <Alert
              tone="info"
              title={isWaitingOnApproval ? "Waiting on approval" : "Pending approval"}
              actions={
                <Button variant="outline" size="xs" asChild>
                  <a href={requests.href}>Review requests</a>
                </Button>
              }
            >
              {isWaitingOnApproval
                ? `${pendingRequestsText(requests)} Its secrets appear here once it's approved.`
                : pendingRequestsText(requests)}
            </Alert>
          </TableCell>
        </TableRow>
      )}
      {ctx.single && expanded && !first.revoked && !isWaitingOnApproval && (
        <TableRow className={styles.nestedHead}>
          <TableCell pin="start" selection divider={false} />
          <TableCell pin="start" pinOffset="var(--cipher-size-row)" className={styles.nameCell}>
            <span>Name</span>
          </TableCell>
          <TableCell colSpan={2} className={styles.valueCell}>
            Value
          </TableCell>
        </TableRow>
      )}
      {ctx.single &&
        keys.map((secret) => (
          <TableRow key={secret.id} className={`${styles.importedRow} ${styles.topAligned}`}>
            <TableCell pin="start" selection divider={false} />
            <TableCell pin="start" pinOffset="var(--cipher-size-row)" className={styles.nameCell}>
              <div className={styles.nameLine}>
                <span className={styles.truncate}>{secret.name}</span>
              </div>
            </TableCell>
            <TableCell colSpan={2} className={styles.valueCell}>
              <div className={styles.nameLine}>
                <ImportedValue
                  secret={secret}
                  overriddenBy={
                    ownKeys.has(secret.name)
                      ? `${environmentLabel(first.environment)} ${first.path}`
                      : undefined
                  }
                  visible={revealAll}
                />
              </div>
            </TableCell>
          </TableRow>
        ))}
      {ctx.single && expanded && !first.revoked && emptyMessage && (
        <TableRow className={styles.importedRow}>
          <TableCell pin="start" selection divider={false} />
          <TableCell colSpan={3} className={styles.subtle}>
            {emptyMessage}
          </TableCell>
        </TableRow>
      )}
      {ctx.single && expanded && first.revoked && (
        <TableRow className={styles.importedRow}>
          <TableCell pin="start" selection divider={false} />
          <TableCell colSpan={3} className={styles.subtle}>
            Access to this source was revoked, so its secrets are not shown.
          </TableCell>
        </TableRow>
      )}
      {!ctx.single &&
        importedKeys.map((name) => (
          <TableRow key={name} className={styles.importedRow}>
            <TableCell pin="start" selection divider={false} />
            <TableCell pin="start" pinOffset="var(--cipher-size-row)" className={styles.nameCell}>
              <div className={styles.truncate}>{name}</div>
            </TableCell>
            {ctx.columns.map((environment) =>
              sourceColumn === environment.value && !entryAt(environment.value) ? (
                <SourceKeyCell
                  key={environment.value}
                  destinations={readable
                    .filter((entry) => source.secrets(entry).some((secret) => secret.name === name))
                    .map((entry) => environmentLabel(entry.environment))}
                />
              ) : (
                <ImportedKeyCell
                  key={environment.value}
                  entry={entryAt(environment.value)}
                  name={name}
                  source={source}
                />
              )
            )}
            <TableActionsCell slots={ctx.narrow ? 1 : ROW_ACTION_SLOTS} />
          </TableRow>
        ))}
      {!ctx.single && expanded && importedKeys.length === 0 && (
        <TableRow className={styles.importedRow}>
          <TableCell pin="start" selection divider={false} />
          <TableCell colSpan={ctx.columns.length + 2} className={styles.subtle}>
            {multiEmpty}
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

export const kindRowKinds = Object.keys(specs) as (keyof typeof specs)[];
export const managerActions = (manager: SecretManager, ctx: RowContext) =>
  specs[manager.kind].actions(manager, ctx);

export const KindRow = memo(KindRowView, sameRow);
export const FolderRow = memo(FolderRowView, sameRow);
