import { useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  AlertTriangleIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  ClockIcon,
  CopyIcon,
  EllipsisVerticalIcon,
  InfoIcon,
  PencilIcon,
  PlusIcon,
  ShieldAlertIcon,
  ShieldOffIcon,
  Trash2Icon
} from "lucide-react";
import { z } from "zod";

import { createNotification } from "@app/components/notifications";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  CopyButton,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DocumentationLinkBadge,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  IconButton,
  Input,
  Label,
  Pagination,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { copyToClipboard } from "@app/helpers/clipboard";
import {
  useCreateEncryptionKeyRotation,
  useDeleteExpiringEncryptionKey,
  useDeleteStagedEncryptionKey,
  useGetEncryptionKeyRotations,
  useGetEncryptionRootKey,
  useUpdateEncryptionKeyName
} from "@app/hooks/api";
import {
  RootKeyEncryptionStrategy,
  TCreatedEncryptionKeyRotation
} from "@app/hooks/api/admin/types";

const ROTATION_DOCS_URL =
  "https://infisical.com/docs/self-hosting/guides/rotating-the-encryption-key";

const MAX_KEY_NAME_LENGTH = 64;

const formatShortKeyId = (label: string) => label.slice(0, 8);

const renameKeySchema = z.object({
  name: z
    .string()
    .trim()
    .max(MAX_KEY_NAME_LENGTH, `Label must be ${MAX_KEY_NAME_LENGTH} characters or fewer`)
});

type TRenameKeyForm = z.infer<typeof renameKeySchema>;

type TEditingKey = {
  label: string;
  name: string | null;
};

const renderKeyIdentity = (label: string | null, name: string | null) => {
  if (name) {
    return <span className="truncate text-foreground">{name}</span>;
  }

  if (label) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="font-mono text-muted">{formatShortKeyId(label)}</span>
        </TooltipTrigger>
        <TooltipContent className="font-mono text-xs">ID: {label}</TooltipContent>
      </Tooltip>
    );
  }

  return <span className="text-muted">Unlabeled</span>;
};

const renderKeyReference = (
  key: { label: string | null; name: string | null },
  fallback: string,
  options?: { prefixId?: boolean }
) => {
  if (key.name) {
    return <span className="font-medium text-foreground">{key.name}</span>;
  }

  if (key.label) {
    if (options?.prefixId) {
      return (
        <>
          with ID <span className="font-mono text-foreground">{key.label}</span>
        </>
      );
    }
    return <span className="font-mono text-foreground">{key.label}</span>;
  }

  return fallback;
};

export const EncryptionKeyRotationSection = () => {
  const { data: rootKey, isPending, isError } = useGetEncryptionRootKey();
  const { mutateAsync: createRotation, isPending: isCreating } = useCreateEncryptionKeyRotation();
  const { mutateAsync: updateKeyName, isPending: isUpdatingName } = useUpdateEncryptionKeyName();
  const { mutateAsync: deleteStagedKey, isPending: isDiscarding } = useDeleteStagedEncryptionKey();
  const { mutateAsync: deleteExpiringKey, isPending: isRemoving } =
    useDeleteExpiringEncryptionKey();

  const [generatedKey, setGeneratedKey] = useState<TCreatedEncryptionKeyRotation | null>(null);
  const [editingKey, setEditingKey] = useState<TEditingKey | null>(null);
  const [isDeactivateOpen, setIsDeactivateOpen] = useState(false);
  const [acceptsKeyReplacement, setAcceptsKeyReplacement] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [overrideStraggler, setOverrideStraggler] = useState(false);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(20);
  const { data: rotationsPage } = useGetEncryptionKeyRotations({
    offset: (page - 1) * perPage,
    limit: perPage
  });

  const renameForm = useForm<TRenameKeyForm>({
    resolver: zodResolver(renameKeySchema),
    defaultValues: { name: "" }
  });

  const newKeyLabelForm = useForm<TRenameKeyForm>({
    resolver: zodResolver(renameKeySchema),
    defaultValues: { name: "" }
  });

  if (isError || (!isPending && !rootKey)) {
    return (
      <Card className="mt-6">
        <CardHeader>
          <CardTitle>
            Root Encryption Keys
            <DocumentationLinkBadge href={ROTATION_DOCS_URL} />
          </CardTitle>
        </CardHeader>
        <CardContent>
          <Alert variant="warning">
            <AlertTriangleIcon />
            <AlertTitle>Encryption status could not be loaded</AlertTitle>
            <AlertDescription>
              Reload the page to try again. While this is unavailable you cannot generate, discard,
              or remove an encryption key from here.
            </AlertDescription>
          </Alert>
        </CardContent>
      </Card>
    );
  }

  if (isPending || !rootKey) return null;

  const isHsmManaged = rootKey.encryptionStrategy === RootKeyEncryptionStrategy.HSM;

  const closeGeneratedDialog = () => {
    setGeneratedKey(null);
    newKeyLabelForm.reset({ name: "" });
    setAcceptsKeyReplacement(false);
  };

  const handleGenerate = async () => {
    const rotation = await createRotation({ replaceStaged: Boolean(rootKey.staged) });
    setAcceptsKeyReplacement(false);
    newKeyLabelForm.reset({ name: "" });
    setGeneratedKey(rotation);
  };

  const handleConfirmStoredKey = async ({ name }: TRenameKeyForm) => {
    if (!generatedKey) return;
    const trimmedName = name.trim();
    if (trimmedName) {
      try {
        await updateKeyName({ label: generatedKey.label, name: trimmedName });
      } catch {
        return;
      }
    }
    closeGeneratedDialog();
  };

  const openRenameDialog = (target: TEditingKey) => {
    renameForm.reset({ name: target.name ?? "" });
    setEditingKey(target);
  };

  const closeRenameDialog = () => {
    setEditingKey(null);
    renameForm.reset({ name: "" });
  };

  const handleRenameSubmit = async ({ name }: TRenameKeyForm) => {
    if (!editingKey) return;
    const normalized = name.trim() || null;
    try {
      await updateKeyName({ label: editingKey.label, name: normalized });
    } catch {
      return;
    }
    createNotification({
      type: "success",
      text: normalized ? "Encryption key label updated." : "Encryption key label removed."
    });
    closeRenameDialog();
  };

  const handleCopyKeyId = async (label: string) => {
    try {
      await copyToClipboard(label);
      createNotification({ type: "info", text: "Key ID copied to clipboard." });
    } catch {
      createNotification({ type: "error", text: "Failed to copy key ID to clipboard." });
    }
  };

  const handleDiscard = async () => {
    if (!rootKey.staged?.label) return;
    await deleteStagedKey({ label: rootKey.staged.label });
    createNotification({ type: "success", text: "Generated encryption key discarded." });
  };

  const closeDeactivateDialog = () => {
    setIsDeactivateOpen(false);
    setAcknowledged(false);
    setOverrideStraggler(false);
  };

  const handleRemoveExpiring = async () => {
    if (!rootKey.expiring?.label) return;
    try {
      await deleteExpiringKey({
        label: rootKey.expiring.label,
        force: overrideStraggler
      });
    } catch {
      return;
    }
    closeDeactivateDialog();
    createNotification({ type: "success", text: "Previous encryption key deactivated." });
  };

  return (
    <>
      <Card className="mt-6">
        <CardHeader>
          <CardTitle>
            Root Encryption Keys
            <DocumentationLinkBadge href={ROTATION_DOCS_URL} />
          </CardTitle>
          <CardDescription>
            Rotate the key that protects every secret in this instance. Every key is kept here after
            it is removed, so you can tell which archived key a restored backup needs.
          </CardDescription>
          {!isHsmManaged && (
            <CardAction>
              <Button size="lg" onClick={handleGenerate} isPending={isCreating}>
                <PlusIcon />
                Generate New Key
              </Button>
            </CardAction>
          )}
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {isHsmManaged && (
            <Alert variant="warning">
              <AlertTriangleIcon />
              <AlertDescription>
                This instance wraps its root key with an HSM, so there is no environment variable to
                rotate. Rotate the key on the HSM itself, or switch the encryption strategy to
                software first.
              </AlertDescription>
            </Alert>
          )}

          {rootKey.expiring && (
            <Alert variant="warning">
              <ShieldAlertIcon />
              <AlertTitle>Root encryption key rotation in progress</AlertTitle>
              <AlertDescription>
                <p>
                  The previous key is still active. Once all instances have been migrated to the new
                  encryption key it is safe to remove this key.{" "}
                  <button
                    type="button"
                    className="cursor-pointer underline underline-offset-4 hover:text-foreground"
                    onClick={() => setIsDeactivateOpen(true)}
                  >
                    Deactivate Now
                  </button>
                </p>
              </AlertDescription>
            </Alert>
          )}

          {(rootKey.staged || (rotationsPage?.rotations.length ?? 0) > 0) && (
            <div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Label</TableHead>
                    <TableHead>Active From</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead variant="action" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {/* Pinned rather than a row of the list: a staged key has never encrypted anything,
                      so it is deliberately absent from the history the recovery path reads. */}
                  {rootKey.staged && page === 1 && (
                    <TableRow key="staged">
                      <TableCell>
                        {renderKeyIdentity(rootKey.staged.label, rootKey.staged.name)}
                      </TableCell>
                      <TableCell className="text-foreground/50">
                        generated {new Date(rootKey.staged.createdAt).toLocaleString()}
                      </TableCell>
                      <TableCell>
                        <Badge variant="info">
                          <CircleDashedIcon />
                          Staged, Not Applied
                        </Badge>
                      </TableCell>
                      <TableCell variant="action">
                        <div className="flex justify-end">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <IconButton aria-label="Options" size="xs" variant="ghost">
                                <EllipsisVerticalIcon />
                              </IconButton>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent sideOffset={2} align="end">
                              {rootKey.staged.label && (
                                <>
                                  <DropdownMenuItem
                                    onClick={() =>
                                      openRenameDialog({
                                        label: rootKey.staged!.label!,
                                        name: rootKey.staged!.name
                                      })
                                    }
                                  >
                                    <PencilIcon />
                                    {rootKey.staged.name ? "Edit Label" : "Add Label"}
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    onClick={() => handleCopyKeyId(rootKey.staged!.label!)}
                                  >
                                    <CopyIcon />
                                    Copy Key ID
                                  </DropdownMenuItem>
                                  <DropdownMenuSeparator />
                                </>
                              )}
                              <DropdownMenuItem
                                variant="danger"
                                isDisabled={!rootKey.staged.label || isDiscarding}
                                onClick={handleDiscard}
                              >
                                <Trash2Icon />
                                Discard Key
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </TableCell>
                    </TableRow>
                  )}
                  {rotationsPage?.rotations.map((entry) => {
                    const isExpiringRow = rootKey.expiring?.label === entry.label;
                    return (
                      <TableRow key={entry.label + entry.activatedAt}>
                        <TableCell>{renderKeyIdentity(entry.label, entry.name)}</TableCell>
                        <TableCell>{new Date(entry.activatedAt).toLocaleString()}</TableCell>
                        <TableCell>
                          {!entry.supersededAt && (
                            <Badge variant="success">
                              <CircleCheckIcon />
                              Active
                            </Badge>
                          )}
                          {entry.supersededAt &&
                            !entry.retiredAt &&
                            (isExpiringRow && rootKey.expiring ? (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Badge variant="warning">
                                    <ClockIcon />
                                    Expires{" "}
                                    {new Date(rootKey.expiring.expiresAt).toLocaleDateString()}
                                  </Badge>
                                </TooltipTrigger>
                                <TooltipContent>
                                  Removed automatically on{" "}
                                  {new Date(rootKey.expiring.expiresAt).toLocaleString()}
                                </TooltipContent>
                              </Tooltip>
                            ) : (
                              <Badge variant="neutral">
                                <ClockIcon />
                                Expiring
                              </Badge>
                            ))}
                          {entry.retiredAt && (
                            <Badge variant="neutral">
                              <CircleSlashIcon />
                              Removed
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell variant="action">
                          <div className="flex justify-end">
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <IconButton aria-label="Options" size="xs" variant="ghost">
                                  <EllipsisVerticalIcon />
                                </IconButton>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent sideOffset={2} align="end">
                                <DropdownMenuItem
                                  onClick={() =>
                                    openRenameDialog({ label: entry.label, name: entry.name })
                                  }
                                >
                                  <PencilIcon />
                                  {entry.name ? "Edit Label" : "Add Label"}
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={() => handleCopyKeyId(entry.label)}>
                                  <CopyIcon />
                                  Copy Key ID
                                </DropdownMenuItem>
                                {isExpiringRow && (
                                  <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                      variant="danger"
                                      onClick={() => setIsDeactivateOpen(true)}
                                    >
                                      <ShieldOffIcon />
                                      Deactivate Key
                                    </DropdownMenuItem>
                                  </>
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
              {(rotationsPage?.totalCount ?? 0) > perPage && (
                <Pagination
                  count={rotationsPage?.totalCount ?? 0}
                  page={page}
                  perPage={perPage}
                  onChangePage={setPage}
                  onChangePerPage={(rows) => {
                    setPerPage(rows);
                    setPage(1);
                  }}
                />
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {rootKey.expiring && (
        <AlertDialog
          open={isDeactivateOpen}
          onOpenChange={(open) => {
            if (isRemoving) return;
            if (open) setIsDeactivateOpen(true);
            else closeDeactivateDialog();
          }}
        >
          <AlertDialogContent className="sm:max-w-xl!">
            <AlertDialogHeader>
              <AlertDialogTitle>Deactivate the Previous Key</AlertDialogTitle>
              <AlertDialogDescription>
                The key {renderKeyReference(rootKey.expiring, "from your last rotation")} stops
                opening this database. It stays in the key history so you can tell which archived
                key a restored backup needs.
              </AlertDialogDescription>
            </AlertDialogHeader>

            {rootKey.expiring.lastResolvedAt ? (
              <Alert variant="warning">
                <AlertTriangleIcon />
                <AlertTitle>An instance may still be running on this key</AlertTitle>
                <AlertDescription>
                  One last started on it{" "}
                  {new Date(rootKey.expiring.lastResolvedAt).toLocaleString()}. That is the last
                  time the key was used. Check your fleet before continuing: any instance that
                  hasn&apos;t restarted onto the new key will fail to start.
                </AlertDescription>
              </Alert>
            ) : (
              <Alert variant="success">
                <CircleCheckIcon />
                <AlertTitle>No instance is running on this key</AlertTitle>
                <AlertDescription>
                  Nothing has started on it since the rotation. Instances that have not restarted
                  yet will not have reported.
                </AlertDescription>
              </Alert>
            )}

            <div className="flex flex-col gap-3">
              {rootKey.expiring.lastResolvedAt && (
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="override-straggler"
                    variant="warning"
                    isChecked={overrideStraggler}
                    onCheckedChange={(value) => setOverrideStraggler(value === true)}
                  />
                  <Label htmlFor="override-straggler" className="text-xs font-normal text-label">
                    I have verified that no Infisical instance is still running with the old key,
                    and I understand that any instance that has not been given the new key will fail
                    its next restart.
                  </Label>
                </div>
              )}
              <div className="flex items-start gap-2">
                <Checkbox
                  id="ack-remove-old-key"
                  variant="warning"
                  isChecked={acknowledged}
                  onCheckedChange={(value) => setAcknowledged(value === true)}
                />
                <Label htmlFor="ack-remove-old-key" className="text-xs font-normal text-label">
                  I have archived the old key somewhere I can recover it. Database backups taken
                  before this rotation can only be opened with it, and it cannot be recovered from
                  here.
                </Label>
              </div>
            </div>

            <AlertDialogFooter>
              <AlertDialogCancel isDisabled={isRemoving}>Cancel</AlertDialogCancel>
              <Button
                variant="danger"
                size="sm"
                isDisabled={
                  !acknowledged ||
                  !rootKey.expiring.label ||
                  (Boolean(rootKey.expiring.lastResolvedAt) && !overrideStraggler)
                }
                isPending={isRemoving}
                onClick={handleRemoveExpiring}
              >
                Deactivate Key
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}

      <Dialog
        open={Boolean(editingKey)}
        onOpenChange={(open) => {
          if (!open) closeRenameDialog();
        }}
      >
        <DialogContent isPending={isUpdatingName}>
          <DialogHeader>
            <DialogTitle>
              {editingKey?.name ? "Edit Encryption Key Label" : "Add Encryption Key Label"}
            </DialogTitle>
            <DialogDescription>
              Give this key a recognizable label to tell it apart in your rotation history.
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex min-h-0 flex-1 flex-col gap-6"
            onSubmit={renameForm.handleSubmit(handleRenameSubmit)}
          >
            <DialogBody>
              <Controller
                control={renameForm.control}
                name="name"
                render={({ field, fieldState: { error } }) => (
                  <Field>
                    <FieldLabel htmlFor="encryption-key-name">Label</FieldLabel>
                    <Input
                      id="encryption-key-name"
                      placeholder="e.g. Production Q4 2026"
                      maxLength={MAX_KEY_NAME_LENGTH}
                      isError={Boolean(error)}
                      {...field}
                    />
                    <FieldDescription>Leave blank to clear the label.</FieldDescription>
                    <FieldError>{error?.message}</FieldError>
                  </Field>
                )}
              />
            </DialogBody>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="ghost" type="button">
                  Cancel
                </Button>
              </DialogClose>
              <Button variant="neutral" type="submit" isPending={isUpdatingName}>
                Save
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(generatedKey)}
        onOpenChange={(open) => {
          if (!open) closeGeneratedDialog();
        }}
      >
        <DialogContent className="max-w-3xl" isPending={isUpdatingName}>
          <DialogHeader>
            <DialogTitle>Copy Your New Encryption Key</DialogTitle>
            <DialogDescription>
              This is the only time it will be shown. If you lose it before applying it, discard it
              and generate another.
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex min-h-0 flex-1 flex-col gap-6"
            onSubmit={newKeyLabelForm.handleSubmit(handleConfirmStoredKey)}
          >
            <DialogBody className="flex flex-col gap-4">
              <div className="flex flex-col gap-1">
                <span className="text-xs text-accent">Set this environment variable</span>
                <div className="flex items-center gap-2 rounded-md border border-border bg-container p-2">
                  <p className="grow font-mono text-sm break-all text-foreground">
                    ENCRYPTION_KEY={generatedKey?.key}
                  </p>
                  <CopyButton
                    value={`ENCRYPTION_KEY=${generatedKey?.key}`}
                    ariaLabel="Copy encryption key"
                  />
                </div>
              </div>

              <Controller
                control={newKeyLabelForm.control}
                name="name"
                render={({ field, fieldState: { error } }) => (
                  <Field>
                    <FieldLabel htmlFor="new-encryption-key-name">Label (optional)</FieldLabel>
                    <Input
                      id="new-encryption-key-name"
                      placeholder="e.g. Production Q4 2026"
                      maxLength={MAX_KEY_NAME_LENGTH}
                      isError={Boolean(error)}
                      {...field}
                    />
                    <FieldDescription>
                      Give this key a recognizable label to identify it in your rotation history.
                    </FieldDescription>
                    <FieldError>{error?.message}</FieldError>
                  </Field>
                )}
              />

              <div className="flex flex-col gap-1">
                <span className="text-xs text-accent">Key ID</span>
                <div className="flex items-center gap-2 rounded-md border border-border bg-container p-2">
                  <p className="grow font-mono text-sm break-all text-foreground">
                    {generatedKey?.label}
                  </p>
                  <CopyButton value={generatedKey?.label ?? ""} ariaLabel="Copy key ID" />
                </div>
                <p className="mt-1 text-xs text-accent">
                  Store this alongside the key. It is how you identify which key a database backup
                  needs.
                </p>
              </div>

              {generatedKey?.removesExpiringKey && (
                <div className="flex items-start gap-2 rounded-md border border-warning/20 bg-warning/5 p-3">
                  <Checkbox
                    id="ack-replaces-expiring-key"
                    variant="warning"
                    isChecked={acceptsKeyReplacement}
                    onCheckedChange={(value) => setAcceptsKeyReplacement(value === true)}
                  />
                  <Label
                    htmlFor="ack-replaces-expiring-key"
                    className="text-xs font-normal text-label"
                  >
                    <span>
                      Applying this key removes the key{" "}
                      {renderKeyReference(
                        generatedKey.removesExpiringKey,
                        "still expiring from an earlier rotation",
                        { prefixId: true }
                      )}
                      . Any instance that started on this removed key will fail. The current active
                      key will not be removed, it will become the new expiring key.
                    </span>
                  </Label>
                </div>
              )}

              <Alert variant="info">
                <InfoIcon />
                <AlertDescription>
                  Nothing has changed yet. Deploy this value, and the rotation takes effect when the
                  first instance starts with it.
                </AlertDescription>
              </Alert>
            </DialogBody>
            <DialogFooter>
              <Button
                type="submit"
                isPending={isUpdatingName}
                isDisabled={Boolean(generatedKey?.removesExpiringKey) && !acceptsKeyReplacement}
              >
                I Have Stored the Key
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
};
