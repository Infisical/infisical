import { useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { Alert, AlertDescription } from "@infisical/cipher/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  DiscardChangesAlertDialog
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { RowButton } from "@infisical/cipher/ui/row-link";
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
import { Heading, Meta, Text } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { format } from "date-fns";

import {
  ProjectPermissionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import type { TPkiAlert } from "@app/hooks/api/pkiAlerts/types";
import { PkiAlertEventTypeV2, type TPkiAlertV2 } from "@app/hooks/api/pkiAlertsV2/types";
import { PkiItemType } from "@app/hooks/api/pkiCollections/constants";
import type { TPkiCollection } from "@app/hooks/api/pkiCollections/types";

import { formatDate } from "../../access/roles";
import { failed, readableFailure, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import type { TLegacyCollectionItem } from "../../data/cert-manager-settings/contract-legacy";
import { formatAlertBefore } from "../ApplicationDetailsByIDPage/shared";
import { LastRun, LegacyAlertSheet, legacyEventLabel } from "./legacy-alert-sheet";
import { RESTRICTED, useSettingsPermission } from "./shared";

const ITEMS_PAGE_SIZE = 25;

const DAY_UNITS = [
  { value: "years", label: "Years", days: 365 },
  { value: "months", label: "Months", days: 30 },
  { value: "weeks", label: "Weeks", days: 7 },
  { value: "days", label: "Days", days: 1 }
] as const;

type DayUnit = (typeof DAY_UNITS)[number]["value"];

const unitDays = (unit: DayUnit) => DAY_UNITS.find((entry) => entry.value === unit)?.days ?? 1;

const splitDays = (days: number) => {
  const unit = DAY_UNITS.find((entry) => days > 0 && days % entry.days === 0) ?? DAY_UNITS[3];
  return { amount: days / unit.days, unit: unit.value };
};

const formatDays = (days: number) => {
  const { amount, unit } = splitDays(days);
  const noun = unit.slice(0, -1);
  return `${amount} ${noun}${amount === 1 ? "" : "s"}`;
};

const splitEmails = (value: string) =>
  value
    .split(",")
    .map((email) => email.trim())
    .filter(Boolean);

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ConfirmDelete = ({
  open,
  title,
  description,
  actionLabel,
  onClose,
  onConfirm
}: {
  open: boolean;
  title: string;
  description: string;
  actionLabel: string;
  onClose: () => void;
  onConfirm: () => Promise<boolean>;
}) => {
  const [pending, setPending] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && onClose()}>
      <AlertDialogContent tone="danger" pending={pending}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={async (event) => {
              event.preventDefault();
              setPending(true);
              let done = false;
              try {
                done = await onConfirm();
              } finally {
                setPending(false);
              }
              if (done) onClose();
            }}
          >
            {actionLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

const Recipients = ({ emails }: { emails: string[] }) => {
  if (!emails.length) return <Meta mono={false}>None</Meta>;
  const hidden = emails.length - 1;
  return (
    <Inline gap={4} align="center" wrap={false}>
      <span>{emails[0]}</span>
      {hidden > 0 && (
        <Tooltip content={emails.slice(1).join(", ")}>
          <Meta tabIndex={0}>{`+${hidden}`}</Meta>
        </Tooltip>
      )}
    </Inline>
  );
};

const UnscopedAlertsCard = ({
  alerts,
  canDelete
}: {
  alerts: TPkiAlertV2[];
  canDelete: boolean;
}) => {
  const remove = useV4Adapter("certManagerSettings").useDeleteUnscopedLegacyAlert();
  const [viewing, setViewing] = useState<TPkiAlertV2>();
  const [deleting, setDeleting] = useState<TPkiAlertV2>();

  const columns: DataTableColumn<TPkiAlertV2>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      maxWidth: 280,
      text: (alert) => alert.name,
      secondary: (alert) => alert.description || undefined,
      render: (alert) => <RowButton onClick={() => setViewing(alert)}>{alert.name}</RowButton>
    },
    {
      id: "event",
      header: "Event",
      render: (alert) => legacyEventLabel[alert.eventType] ?? alert.eventType
    },
    {
      id: "status",
      header: "Status",
      render: (alert) => (
        <Badge tone={alert.enabled ? "ok" : "outline"}>
          {alert.enabled ? "Enabled" : "Disabled"}
        </Badge>
      )
    },
    {
      id: "before",
      header: "Alert before",
      render: (alert) =>
        alert.eventType === PkiAlertEventTypeV2.EXPIRATION ? (
          formatAlertBefore(alert.alertBefore)
        ) : (
          <Meta mono={false}>None</Meta>
        )
    },
    {
      id: "last-run",
      header: "Last run",
      render: (alert) =>
        alert.lastRun ? (
          <LastRun
            ok={alert.lastRun.status === "success"}
            at={alert.lastRun.timestamp}
            error={alert.lastRun.error}
          />
        ) : (
          <Meta mono={false}>Never</Meta>
        )
    }
  ];

  return (
    <>
      <Card
        variant="framed"
        flush
        title="Project alerts"
        hint="Alerts that aren't tied to an application. They can no longer be edited."
      >
        <DataTable
          label="Legacy project alerts"
          rows={alerts}
          columns={columns}
          getRowId={(alert) => alert.id}
          rowLabel={(alert) => alert.name}
          rowActions={{
            inline: [{ label: "View details", icon: "eye", onSelect: setViewing }],
            renderMenu: (alert) => (
              <DropdownMenuItem
                variant="destructive"
                disabledReason={canDelete ? undefined : RESTRICTED}
                onSelect={() => setDeleting(alert)}
              >
                <Icon name="trash" />
                Delete
              </DropdownMenuItem>
            )
          }}
        />
      </Card>
      <LegacyAlertSheet alert={viewing} onClose={() => setViewing(undefined)} />
      <ConfirmDelete
        open={Boolean(deleting)}
        title={`Delete ${deleting?.name ?? "alert"}?`}
        description="Notifications for this alert stop at once. You can't undo this."
        actionLabel="Delete alert"
        onClose={() => setDeleting(undefined)}
        onConfirm={async () => {
          if (!deleting) return true;
          try {
            await remove.mutateAsync({ alertId: deleting.id });
          } catch (error) {
            failed("Couldn't delete the alert", error);
            return false;
          }
          saved(`Alert "${deleting.name}" deleted`);
          return true;
        }}
      />
    </>
  );
};

type AlertDraft = {
  name: string;
  collectionId: string;
  amount: string;
  unit: DayUnit;
  emails: string;
};

const toDraft = (alert: TPkiAlert): AlertDraft => {
  const { amount, unit } = splitDays(alert.alertBeforeDays);
  return {
    name: alert.name,
    collectionId: alert.pkiCollectionId,
    amount: String(amount),
    unit,
    emails: splitEmails(alert.recipientEmails).join(", ")
  };
};

const CollectionAlertDialog = ({
  alert,
  collections,
  onClose
}: {
  alert: TPkiAlert;
  collections: TPkiCollection[];
  onClose: () => void;
}) => {
  const update = useV4Adapter("certManagerSettings").useUpdateCollectionAlert();
  const initial = toDraft(alert);
  const [draft, setDraft] = useState(initial);
  const completed = useRef(false);
  const isDirty = (Object.keys(initial) as (keyof AlertDraft)[]).some(
    (key) => initial[key] !== draft[key]
  );
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty,
    onDiscard: onClose
  });
  const set = (patch: Partial<AlertDraft>) => setDraft((current) => ({ ...current, ...patch }));

  const validate = () => {
    const fields: Record<string, string> = {};
    if (!draft.name.trim()) fields.name = "Enter a name";
    if (!draft.collectionId) fields.collection = "Choose a collection";
    const amount = Number(draft.amount);
    if (!Number.isInteger(amount) || amount < 1) fields.before = "Enter a whole number above 0";
    const emails = splitEmails(draft.emails);
    if (!emails.length) fields.emails = "Enter at least one email";
    else if (emails.some((email) => !EMAIL_PATTERN.test(email)))
      fields.emails = "Separate valid email addresses with commas";
    return Object.keys(fields).length ? { fields } : true;
  };

  return (
    <>
      <MultiStep
        variant="dialog"
        open
        onOpenChange={(open) => {
          if (open) return;
          if (completed.current) onClose();
          else requestDiscard();
        }}
        title={`Edit ${alert.name}`}
        completeLabel="Save"
        onComplete={async () => {
          await update
            .mutateAsync({
              alertId: alert.id,
              name: draft.name.trim(),
              pkiCollectionId: draft.collectionId,
              alertBeforeDays: Number(draft.amount) * unitDays(draft.unit),
              emails: splitEmails(draft.emails)
            })
            .catch(readableFailure("Couldn't save the alert"));
          saved(`Alert "${draft.name.trim()}" saved`);
          completed.current = true;
          onClose();
          return true;
        }}
        steps={[
          {
            title: "Details",
            disabledReason: isDirty ? undefined : "No changes to save",
            validate,
            content: (
              <Stack gap={16}>
                <Field label="Name" name="name">
                  <Input
                    value={draft.name}
                    autoComplete="off"
                    onChange={(event) => set({ name: event.target.value })}
                  />
                </Field>
                <Field label="Collection" name="collection">
                  <Combobox
                    label="Collection"
                    placeholder="Select a collection"
                    options={collections.map((collection) => ({
                      value: collection.id,
                      label: collection.name
                    }))}
                    value={draft.collectionId}
                    onValueChange={(collectionId) => set({ collectionId })}
                  />
                </Field>
                <Inline gap={8} wrap={false} align="start">
                  <Field label="Alert before" name="before" className="flex-1">
                    <Input
                      type="number"
                      min={1}
                      value={draft.amount}
                      onChange={(event) => set({ amount: event.target.value })}
                    />
                  </Field>
                  <Field label="Unit" className="flex-1">
                    <Select
                      label="Unit"
                      value={draft.unit}
                      options={DAY_UNITS.map(({ value, label }) => ({ value, label }))}
                      onChange={(unit) => set({ unit: unit as DayUnit })}
                    />
                  </Field>
                </Inline>
                <Field
                  label="Recipients"
                  name="emails"
                  description="Separate email addresses with commas."
                >
                  <Input
                    value={draft.emails}
                    autoComplete="off"
                    onChange={(event) => set({ emails: event.target.value })}
                  />
                </Field>
              </Stack>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </>
  );
};

const CollectionAlertSheet = ({
  alert,
  collectionName,
  canEdit,
  onEdit,
  onClose
}: {
  alert?: TPkiAlert;
  collectionName?: string;
  canEdit: boolean;
  onEdit: (alert: TPkiAlert) => void;
  onClose: () => void;
}) => (
  <Sheet open={Boolean(alert)} onOpenChange={(open) => !open && onClose()}>
    <SheetContent>
      <SheetHeader>
        <SheetTitle>{alert?.name ?? "Collection alert"}</SheetTitle>
      </SheetHeader>
      <SheetBody>
        {alert && (
          <DataList
            variant="props"
            density="compact"
            items={[
              ["Event", "Certificate expiration"],
              ["Collection", collectionName ?? "Unavailable"],
              ["Alert before", formatDays(alert.alertBeforeDays)],
              [
                "Recipients",
                <Stack key="recipients" gap={4}>
                  {splitEmails(alert.recipientEmails).map((email) => (
                    <span key={email}>{email}</span>
                  ))}
                </Stack>
              ],
              ["Created", formatDate(alert.createdAt)],
              ["Updated", formatDate(alert.updatedAt)]
            ]}
          />
        )}
      </SheetBody>
      <SheetFooter>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
        <Button
          variant="outline"
          icon="pencil"
          disabledReason={canEdit ? undefined : RESTRICTED}
          onClick={() => alert && onEdit(alert)}
        >
          Edit
        </Button>
      </SheetFooter>
    </SheetContent>
  </Sheet>
);

const CollectionAlertsCard = ({
  alerts,
  collections,
  canEdit,
  canDelete
}: {
  alerts: TPkiAlert[];
  collections: TPkiCollection[];
  canEdit: boolean;
  canDelete: boolean;
}) => {
  const remove = useV4Adapter("certManagerSettings").useDeleteCollectionAlert();
  const [viewing, setViewing] = useState<TPkiAlert>();
  const [editing, setEditing] = useState<TPkiAlert>();
  const [deleting, setDeleting] = useState<TPkiAlert>();
  const collectionName = (id: string) => collections.find((entry) => entry.id === id)?.name;
  const edit = (alert: TPkiAlert) => {
    setViewing(undefined);
    setEditing(alert);
  };

  const columns: DataTableColumn<TPkiAlert>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      maxWidth: 280,
      text: (alert) => alert.name,
      render: (alert) => <RowButton onClick={() => setViewing(alert)}>{alert.name}</RowButton>
    },
    {
      id: "collection",
      header: "Collection",
      text: (alert) => collectionName(alert.pkiCollectionId) ?? "",
      render: (alert) =>
        collectionName(alert.pkiCollectionId) ?? <Meta mono={false}>Unavailable</Meta>
    },
    {
      id: "before",
      header: "Alert before",
      render: (alert) => formatDays(alert.alertBeforeDays)
    },
    {
      id: "recipients",
      header: "Recipients",
      render: (alert) => <Recipients emails={splitEmails(alert.recipientEmails)} />
    }
  ];

  const rowActions: DataTableRowActions<TPkiAlert> = {
    inline: [
      canEdit
        ? { label: "Edit", icon: "pencil", onSelect: edit }
        : { label: "View details", icon: "eye", onSelect: setViewing }
    ],
    renderMenu: (alert) => (
      <DropdownMenuItem
        variant="destructive"
        disabledReason={canDelete ? undefined : RESTRICTED}
        onSelect={() => setDeleting(alert)}
      >
        <Icon name="trash" />
        Delete
      </DropdownMenuItem>
    )
  };

  return (
    <>
      <Card variant="framed" flush title="Collection alerts">
        <DataTable
          label="Collection alerts"
          rows={alerts}
          columns={columns}
          rowActions={rowActions}
          getRowId={(alert) => alert.id}
          rowLabel={(alert) => alert.name}
        />
      </Card>
      <CollectionAlertSheet
        alert={viewing}
        collectionName={viewing ? collectionName(viewing.pkiCollectionId) : undefined}
        canEdit={canEdit}
        onEdit={edit}
        onClose={() => setViewing(undefined)}
      />
      {editing && (
        <CollectionAlertDialog
          key={editing.id}
          alert={editing}
          collections={collections}
          onClose={() => setEditing(undefined)}
        />
      )}
      <ConfirmDelete
        open={Boolean(deleting)}
        title={`Delete ${deleting?.name ?? "alert"}?`}
        description="Notifications for this alert stop at once. You can't undo this."
        actionLabel="Delete alert"
        onClose={() => setDeleting(undefined)}
        onConfirm={async () => {
          if (!deleting) return true;
          try {
            await remove.mutateAsync({ alertId: deleting.id });
          } catch (error) {
            failed("Couldn't delete the alert", error);
            return false;
          }
          saved(`Alert "${deleting.name}" deleted`);
          return true;
        }}
      />
    </>
  );
};

const ITEM_TYPE_LABELS: Record<string, string> = {
  [PkiItemType.CERTIFICATE]: "Certificate",
  [PkiItemType.CA]: "Certificate authority"
};

const CollectionItemsSheet = ({
  collection,
  canRemove,
  onClose
}: {
  collection?: TPkiCollection;
  canRemove: boolean;
  onClose: () => void;
}) => {
  const settings = useV4Adapter("certManagerSettings");
  const [page, setPage] = useState(1);
  const { data, isPending } = settings.useCollectionItems({
    collectionId: collection?.id ?? "",
    offset: (page - 1) * ITEMS_PAGE_SIZE,
    limit: ITEMS_PAGE_SIZE
  });
  const removeItem = settings.useRemoveCollectionItem();
  const [removing, setRemoving] = useState<TLegacyCollectionItem>();
  const items = data?.collectionItems ?? [];
  const total = data?.totalCount ?? 0;

  const columns: DataTableColumn<TLegacyCollectionItem>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      text: (item) => item.friendlyName,
      secondary: (item) => ITEM_TYPE_LABELS[item.type] ?? item.type,
      render: (item) => item.friendlyName
    },
    {
      id: "expires",
      header: "Expires",
      render: (item) => format(new Date(item.notAfter), "MMM d, yyyy")
    }
  ];

  return (
    <>
      <Sheet open={Boolean(collection)} onOpenChange={(open) => !open && onClose()}>
        <SheetContent size="lg">
          <SheetHeader>
            <SheetTitle>{collection?.name ?? "Collection"}</SheetTitle>
            {collection?.description && (
              <SheetDescription>{collection.description}</SheetDescription>
            )}
          </SheetHeader>
          <SheetBody>
            <DataTable
              label="Collection items"
              rows={items}
              columns={columns}
              getRowId={(item) => item.id}
              rowLabel={(item) => item.friendlyName}
              loading={Boolean(collection) && isPending}
              loadingRows={3}
              ghost={false}
              pagination={
                total > ITEMS_PAGE_SIZE ? (
                  <Pagination
                    label="Collection item pages"
                    variant="compact"
                    page={page}
                    onPageChange={setPage}
                    total={total}
                    pageSize={ITEMS_PAGE_SIZE}
                  />
                ) : undefined
              }
              empty={
                <EmptyState
                  icon="file-key"
                  title="No items"
                  description="This collection holds no certificates or certificate authorities."
                />
              }
              rowActions={{
                renderMenu: (item) => (
                  <DropdownMenuItem
                    variant="destructive"
                    disabledReason={canRemove ? undefined : RESTRICTED}
                    onSelect={() => setRemoving(item)}
                  >
                    <Icon name="x" />
                    Remove
                  </DropdownMenuItem>
                )
              }}
            />
          </SheetBody>
          <SheetFooter>
            <Button variant="outline" onClick={onClose}>
              Close
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
      <ConfirmDelete
        open={Boolean(removing)}
        title={`Remove ${removing?.friendlyName ?? "item"}?`}
        description="Alerts on this collection stop covering it. The item itself isn't changed."
        actionLabel="Remove"
        onClose={() => setRemoving(undefined)}
        onConfirm={async () => {
          if (!removing || !collection) return true;
          try {
            await removeItem.mutateAsync({ collectionId: collection.id, itemId: removing.id });
          } catch (error) {
            failed("Couldn't remove the item", error);
            return false;
          }
          if (items.length === 1 && page > 1) setPage(page - 1);
          saved(`Removed ${removing.friendlyName}`);
          return true;
        }}
      />
    </>
  );
};

const CollectionsCard = ({
  collections,
  alerts,
  canDelete
}: {
  collections: TPkiCollection[];
  alerts?: TPkiAlert[];
  canDelete: boolean;
}) => {
  const remove = useV4Adapter("certManagerSettings").useDeleteCollection();
  const [viewing, setViewing] = useState<TPkiCollection>();
  const [deleting, setDeleting] = useState<TPkiCollection>();
  const alertCount = (id: string) => alerts?.filter((alert) => alert.pkiCollectionId === id).length;
  const deletingAlerts = deleting ? alertCount(deleting.id) : 0;
  const deleteDescription = () => {
    if (deletingAlerts === undefined)
      return "The collection and any alerts on it are deleted. Certificates in it aren't changed. You can't undo this.";
    if (!deletingAlerts)
      return "The collection is deleted. Certificates in it aren't changed. You can't undo this.";
    return `The collection and its ${deletingAlerts === 1 ? "alert are" : `${deletingAlerts} alerts are`} deleted. Certificates in it aren't changed. You can't undo this.`;
  };

  const columns: DataTableColumn<TPkiCollection>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      maxWidth: 320,
      text: (collection) => collection.name,
      secondary: (collection) => collection.description || undefined,
      render: (collection) => (
        <RowButton onClick={() => setViewing(collection)}>{collection.name}</RowButton>
      )
    },
    {
      id: "alerts",
      header: "Alerts",
      render: (collection) => alertCount(collection.id) ?? <Meta mono={false}>Unavailable</Meta>
    },
    {
      id: "created",
      header: "Created",
      render: (collection) => formatDate(collection.createdAt)
    }
  ];

  return (
    <>
      <Card variant="framed" flush title="Certificate collections">
        <DataTable
          label="Certificate collections"
          rows={collections}
          columns={columns}
          getRowId={(collection) => collection.id}
          rowLabel={(collection) => collection.name}
          rowActions={{
            inline: [{ label: "View items", icon: "eye", onSelect: setViewing }],
            renderMenu: (collection) => (
              <DropdownMenuItem
                variant="destructive"
                disabledReason={canDelete ? undefined : RESTRICTED}
                onSelect={() => setDeleting(collection)}
              >
                <Icon name="trash" />
                Delete
              </DropdownMenuItem>
            )
          }}
        />
      </Card>
      <CollectionItemsSheet
        key={viewing?.id}
        collection={viewing}
        canRemove={canDelete}
        onClose={() => setViewing(undefined)}
      />
      <ConfirmDelete
        open={Boolean(deleting)}
        title={`Delete ${deleting?.name ?? "collection"}?`}
        description={deleteDescription()}
        actionLabel="Delete collection"
        onClose={() => setDeleting(undefined)}
        onConfirm={async () => {
          if (!deleting) return true;
          try {
            await remove.mutateAsync({ collectionId: deleting.id });
          } catch (error) {
            failed("Couldn't delete the collection", error);
            return false;
          }
          saved(`Collection "${deleting.name}" deleted`);
          return true;
        }}
      />
    </>
  );
};

export const LegacyAlertsSection = ({ projectId }: { projectId: string }) => {
  const { permission } = useSettingsPermission();
  const settings = useV4Adapter("certManagerSettings");
  const canReadAlerts = permission.can(
    ProjectPermissionActions.Read,
    ProjectPermissionSub.PkiAlerts
  );
  const canReadCollections = permission.can(
    ProjectPermissionActions.Read,
    ProjectPermissionSub.PkiCollections
  );
  const unscoped = settings.useUnscopedLegacyAlerts(canReadAlerts ? projectId : "");
  const collectionAlerts = settings.useCollectionAlerts(canReadAlerts ? projectId : "");
  const collections = settings.useCollections(canReadCollections ? projectId : "");

  const isError = Boolean(unscoped.error || collectionAlerts.error || collections.error);
  const unscopedRows = unscoped.data ?? [];
  const alertRows = collectionAlerts.data ?? [];
  const collectionRows = collections.data ?? [];
  if (!isError && !unscopedRows.length && !alertRows.length && !collectionRows.length) return null;

  const canDeleteAlerts = permission.can(
    ProjectPermissionActions.Delete,
    ProjectPermissionSub.PkiAlerts
  );

  return (
    <Stack gap={16}>
      <Stack gap={4}>
        <Heading level={2} size="section">
          Legacy alerts
        </Heading>
        <Text muted>
          These still send notifications. Recreate the ones you need as alerts above, then delete
          them here.
        </Text>
      </Stack>
      {isError && (
        <Alert tone="warn" title="Some legacy alerts couldn't be loaded">
          <AlertDescription>
            Reload the page to try again. Anything that failed to load isn&apos;t listed.
          </AlertDescription>
        </Alert>
      )}
      {unscopedRows.length > 0 && (
        <UnscopedAlertsCard alerts={unscopedRows} canDelete={canDeleteAlerts} />
      )}
      {alertRows.length > 0 && (
        <CollectionAlertsCard
          alerts={alertRows}
          collections={collectionRows}
          canEdit={permission.can(ProjectPermissionActions.Edit, ProjectPermissionSub.PkiAlerts)}
          canDelete={canDeleteAlerts}
        />
      )}
      {collectionRows.length > 0 && (
        <CollectionsCard
          collections={collectionRows}
          alerts={canReadAlerts && !collectionAlerts.error ? collectionAlerts.data : undefined}
          canDelete={permission.can(
            ProjectPermissionActions.Delete,
            ProjectPermissionSub.PkiCollections
          )}
        />
      )}
    </Stack>
  );
};
