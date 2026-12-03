import { useId, useState } from "react";
import { subject } from "@casl/ability";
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
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { NameLine } from "@infisical/cipher/ui/name-line";
import { SecretInput } from "@infisical/cipher/ui/secret-input";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { SmallText } from "@infisical/cipher/ui/text";
import { Textarea } from "@infisical/cipher/ui/textarea";

import {
  ProjectPermissionAppConnectionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { getAppConnectionMethodDetails } from "@app/helpers/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAppConnection } from "@app/hooks/api/appConnections/types";
import { genericAppConnectionFieldsSchema } from "@app/lib/schemas/app-connections";
import { ProviderLabel } from "@app/pages/v4/components/provider-label";

import { useProjectPermission } from "../../../access/permissions";
import { useProjectScope } from "../../../access/project/scope";
import { saved } from "../../../access/toast";
import { copyText } from "../../../clipboard";
import { useV4Adapter } from "../../../data/adapters";
import { CONNECTION_PRESETS } from "../../../data/integrations/connection-presets";
import { AddConnectionSheet } from "../../../integrations/app-connection-dialogs";

const AWS_PRESET = CONNECTION_PRESETS[AppConnection.AWS];
const RESTRICTED = "Your role doesn't allow this";

const detailsSchema = genericAppConnectionFieldsSchema.pick({ name: true, description: true });

export const useConnectionPermissions = () => {
  const { projectId } = useProjectScope();
  const { permission, isPending } = useProjectPermission(projectId);
  const canFor = (action: ProjectPermissionAppConnectionActions, connectionId: string) =>
    !isPending &&
    permission.can(action, subject(ProjectPermissionSub.AppConnections, { connectionId }));
  return {
    canCreate:
      !isPending &&
      permission.can(
        ProjectPermissionAppConnectionActions.Create,
        ProjectPermissionSub.AppConnections
      ),
    canEdit: (connectionId: string) =>
      canFor(ProjectPermissionAppConnectionActions.Edit, connectionId),
    canDelete: (connectionId: string) =>
      canFor(ProjectPermissionAppConnectionActions.Delete, connectionId)
  };
};

const EditDetailsDialog = ({
  connection,
  onClose
}: {
  connection: TAppConnection;
  onClose: () => void;
}) => {
  const updateConnection = useV4Adapter("agentVaultSettings").useUpdateConnection();
  const formId = useId();
  const [draft, setDraft] = useState({
    name: connection.name,
    description: connection.description ?? ""
  });
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const issues = detailsSchema.safeParse(draft).error?.flatten().fieldErrors;
  const shown = submitted ? issues : undefined;
  const dirty =
    draft.name !== connection.name || draft.description !== (connection.description ?? "");
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent pending={pending}>
        <DialogHeader>
          <DialogTitle>Edit connection details</DialogTitle>
        </DialogHeader>
        <form
          id={formId}
          noValidate
          onSubmit={async (event) => {
            event.preventDefault();
            setSubmitted(true);
            if (issues) return;
            setPending(true);
            try {
              const updated = await updateConnection.mutateAsync({
                app: connection.app,
                connectionId: connection.id,
                name: draft.name,
                description: draft.description.trim() || null
              });
              saved(`${updated.name} updated`);
              onClose();
            } catch {
              setPending(false);
            }
          }}
        >
          <Stack gap={16}>
            <Field label="Name" error={shown?.name?.[0]}>
              <Input
                value={draft.name}
                invalid={Boolean(shown?.name)}
                autoComplete="off"
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              />
            </Field>
            <Field label="Description" optional error={shown?.description?.[0]}>
              <Textarea
                rows={3}
                value={draft.description}
                aria-invalid={Boolean(shown?.description) || undefined}
                onChange={(event) => setDraft({ ...draft, description: event.target.value })}
              />
            </Field>
          </Stack>
        </form>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Cancel</Button>
          </DialogClose>
          <Button type="submit" form={formId} loading={pending} disabled={!dirty}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export const EditCredentialsDialog = ({
  connection,
  onClose
}: {
  connection: TAppConnection;
  onClose: () => void;
}) => {
  const updateConnection = useV4Adapter("agentVaultSettings").useUpdateConnection();
  const formId = useId();
  const method = AWS_PRESET?.methods.find((entry) => entry.value === connection.method);
  const current = (connection.credentials ?? {}) as Record<string, unknown>;
  const [credentials, setCredentials] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      Object.keys(method?.credentials ?? {}).map((key) => {
        const field = method?.fields.find((entry) => entry.name === `credentials.${key}`);
        const value = field?.kind === "secret" ? "" : current[key];
        return [key, typeof value === "string" ? value : ""];
      })
    )
  );
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  if (!AWS_PRESET || !method) return null;
  const result = AWS_PRESET.schema.safeParse({
    app: AppConnection.AWS,
    name: connection.name,
    method: connection.method,
    credentials
  });
  const fieldErrors = Object.fromEntries(
    (result.error?.issues ?? []).map((issue) => [issue.path.join("."), issue.message])
  );
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent pending={pending}>
        <DialogHeader>
          <DialogTitle>Edit credentials for {connection.name}</DialogTitle>
          <DialogDescription>Method: {method.label}</DialogDescription>
        </DialogHeader>
        <form
          id={formId}
          noValidate
          onSubmit={async (event) => {
            event.preventDefault();
            setSubmitted(true);
            if (!result.success) return;
            setPending(true);
            try {
              const credentialsUpdate = {
                method: connection.method,
                credentials: credentials as TAppConnection["credentials"]
              };
              await updateConnection.mutateAsync({
                app: connection.app,
                connectionId: connection.id,
                ...credentialsUpdate
              });
              saved(`${connection.name} credentials updated`);
              onClose();
            } catch {
              setPending(false);
            }
          }}
        >
          <Stack gap={16}>
            {method.fields.map((field) => {
              const key = field.name.replace(/^credentials\./, "");
              const message = submitted ? fieldErrors[field.name] : undefined;
              const update = (value: string) => setCredentials({ ...credentials, [key]: value });
              return (
                <Field
                  key={field.name}
                  label={field.label}
                  optional={field.optional}
                  description={field.description}
                  error={message}
                >
                  {field.kind === "secret" ? (
                    <SecretInput
                      value={credentials[key] ?? ""}
                      invalid={Boolean(message)}
                      onChange={update}
                    />
                  ) : (
                    <Input
                      mono={field.mono}
                      value={credentials[key] ?? ""}
                      placeholder={field.placeholder}
                      invalid={Boolean(message)}
                      autoComplete="off"
                      onChange={(event) => update(event.target.value)}
                    />
                  )}
                </Field>
              );
            })}
          </Stack>
        </form>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Cancel</Button>
          </DialogClose>
          <Button type="submit" form={formId} loading={pending}>
            Update credentials
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

const DeleteConnectionDialog = ({
  connection,
  onClose
}: {
  connection: TAppConnection;
  onClose: () => void;
}) => {
  const deleteConnection = useV4Adapter("agentVaultSettings").useDeleteConnection();
  const [pending, setPending] = useState(false);
  return (
    <AlertDialog open onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent tone="danger" confirmText="delete" pending={pending}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {connection.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Anything that uses this connection stops working. This can&apos;t be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={async (event) => {
              event.preventDefault();
              setPending(true);
              try {
                await deleteConnection.mutateAsync({
                  app: connection.app,
                  connectionId: connection.id
                });
                saved(`${connection.name} deleted`);
                onClose();
              } catch {
                setPending(false);
              }
            }}
          >
            Delete connection
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

type Editing = { kind: "details" | "credentials" | "delete"; connection: TAppConnection };

export const SessionLogConnectionsSheet = ({
  open,
  onOpenChange,
  inUseId
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  inUseId: string | null;
}) => {
  const { projectId } = useProjectScope();
  const settings = useV4Adapter("agentVaultSettings");
  const { data: connections = [], isPending } = settings.useProjectConnections(projectId);
  // Organization connections aren't listed here, so the one session logs use is named when the list is empty.
  const { data: available } = settings.useAvailableConnections(AppConnection.AWS, projectId, {
    enabled: open
  });
  const orgConnectionInUse = available?.find(
    (connection) => connection.id === inUseId && !connection.projectId
  );
  const { canCreate, canEdit, canDelete } = useConnectionPermissions();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Editing>();
  const close = () => setEditing(undefined);

  const columns: DataTableColumn<TAppConnection>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      text: (row) => row.name,
      render: (row) => (
        <Stack gap={0}>
          <NameLine
            badges={
              row.id === inUseId && (
                <Badge tone="info" collapse>
                  In use
                </Badge>
              )
            }
          >
            {row.name}
          </NameLine>
          {row.description && <SmallText muted>{row.description}</SmallText>}
        </Stack>
      )
    },
    {
      id: "method",
      header: "Method",
      width: 200,
      text: (row) => getAppConnectionMethodDetails(row.method).name,
      render: (row) => getAppConnectionMethodDetails(row.method).name
    }
  ];

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent size="lg">
          <SheetHeader
            actions={
              <Button
                variant="accent"
                icon="plus"
                disabledReason={canCreate ? undefined : RESTRICTED}
                onClick={() => setAdding(true)}
              >
                Add connection
              </Button>
            }
          >
            <SheetTitle>
              <ProviderLabel kind="app-connection" value={AppConnection.AWS}>
                AWS connections
              </ProviderLabel>
            </SheetTitle>
            <SheetDescription>
              Only this project can use these. Organization connections live in Integrations.
            </SheetDescription>
          </SheetHeader>
          <SheetBody>
            <DataTable
              ghost={false}
              label="AWS connections"
              rows={connections}
              columns={columns}
              loading={isPending}
              getRowId={(row) => row.id}
              rowLabel={(row) => row.name}
              rowActions={{
                inline: [
                  {
                    label: "Edit credentials",
                    icon: "key",
                    disabledReason: (row) => (canEdit(row.id) ? undefined : RESTRICTED),
                    onSelect: (row) => setEditing({ kind: "credentials", connection: row })
                  }
                ],
                renderMenu: (row) => {
                  const isInUse = row.id === inUseId;
                  let deleteReason: string | undefined;
                  if (!canDelete(row.id)) deleteReason = RESTRICTED;
                  else if (isInUse)
                    deleteReason =
                      "Session logs use this connection. Turn session logs off, or choose another storage, before deleting it.";
                  return (
                    <>
                      <DropdownMenuItem
                        onSelect={async () => {
                          if (await copyText(row.id)) saved("Connection ID copied");
                        }}
                      >
                        <Icon name="copy" />
                        Copy connection ID
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={!canEdit(row.id)}
                        description={canEdit(row.id) ? undefined : RESTRICTED}
                        onSelect={() => setEditing({ kind: "details", connection: row })}
                      >
                        <Icon name="settings" />
                        Edit details
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        variant="destructive"
                        disabled={Boolean(deleteReason)}
                        description={deleteReason}
                        onSelect={() => setEditing({ kind: "delete", connection: row })}
                      >
                        <Icon name="trash" />
                        Delete connection
                      </DropdownMenuItem>
                    </>
                  );
                }
              }}
              empty={
                <EmptyState
                  size="sm"
                  icon="link"
                  title="No connections yet"
                  description={
                    orgConnectionInUse
                      ? `Session logs use ${orgConnectionInUse.name}, an organization connection. Edit it in Integrations.`
                      : "Add an AWS connection, then choose it for session logs."
                  }
                />
              }
            />
          </SheetBody>
        </SheetContent>
      </Sheet>
      <AddConnectionSheet
        open={adding}
        onOpenChange={setAdding}
        app={AppConnection.AWS}
        projectId={projectId}
      />
      {editing?.kind === "details" && (
        <EditDetailsDialog
          key={editing.connection.id}
          connection={editing.connection}
          onClose={close}
        />
      )}
      {editing?.kind === "credentials" && (
        <EditCredentialsDialog
          key={editing.connection.id}
          connection={editing.connection}
          onClose={close}
        />
      )}
      {editing?.kind === "delete" && (
        <DeleteConnectionDialog
          key={editing.connection.id}
          connection={editing.connection}
          onClose={close}
        />
      )}
    </>
  );
};
