import { useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Stack } from "@infisical/cipher/ui/layout";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import { Meta, StatusText } from "@infisical/cipher/ui/text";

import {
  RootKeyEncryptionStrategy,
  type TCreatedEncryptionKeyRotation,
  type TEncryptionKeyRotation,
  type TEncryptionRootKey
} from "@app/hooks/api/admin/types";

import { failed, saved } from "../../access/toast";
import { Muted } from "../../access/ui";
import { copyText } from "../../clipboard";
import { usePageSize } from "../../components/use-page-size";
import { useV4Adapter } from "../../data/adapters";
import { DeactivateKeyDialog } from "./DeactivateKeyDialog";
import { GeneratedKeyDialog } from "./GeneratedKeyDialog";
import { RenameKeyDialog, type RenameKeyTarget } from "./RenameKeyDialog";

type KeyRow =
  | { kind: "staged"; label: string | null; name: string | null; createdAt: string }
  | ({ kind: "rotation" } & TEncryptionKeyRotation);

const rowId = (row: KeyRow) =>
  row.kind === "staged" ? "staged" : `${row.label}-${row.activatedAt}`;

const keyName = (row: KeyRow) => row.name ?? row.label ?? "Unlabeled";

const keyIdLine = (row: KeyRow) => (row.name && row.label ? <Meta mono>{row.label}</Meta> : null);

const KeyStatus = ({ row, rootKey }: { row: KeyRow; rootKey: TEncryptionRootKey }) => {
  if (row.kind === "staged")
    return (
      <StatusText tone="neutral" icon="sync">
        Staged, not applied
      </StatusText>
    );
  if (row.retiredAt)
    return (
      <StatusText tone="neutral" icon="x">
        Removed
      </StatusText>
    );
  if (!row.supersededAt)
    return (
      <StatusText tone="ok" icon="check-c">
        Active
      </StatusText>
    );
  if (rootKey.expiring?.label === row.label)
    return (
      <StatusText
        reason={`Removed automatically on ${new Date(rootKey.expiring.expiresAt).toLocaleString()}`}
        tone="warn"
        icon="clock"
      >
        {`Expires ${new Date(rootKey.expiring.expiresAt).toLocaleDateString()}`}
      </StatusText>
    );
  return (
    <StatusText tone="neutral" icon="clock">
      Expiring
    </StatusText>
  );
};

export const RootKeysSection = () => {
  const admin = useV4Adapter("admin");
  const { data: rootKey, isPending, error } = admin.useEncryptionRootKey();
  const createRotation = admin.useCreateEncryptionKeyRotation();
  const deleteStagedKey = admin.useDeleteStagedEncryptionKey();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize, showPagination] = usePageSize("adminRootKeysTable", 20);
  const { data: rotationsPage, isPending: rotationsPending } = admin.useEncryptionKeyRotations({
    offset: (page - 1) * pageSize,
    limit: pageSize
  });
  const [generatedKey, setGeneratedKey] = useState<TCreatedEncryptionKeyRotation | null>(null);
  const [generating, setGenerating] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [deactivating, setDeactivating] = useState(false);
  const [renaming, setRenaming] = useState<RenameKeyTarget | null>(null);

  if (error || (!isPending && !rootKey))
    return (
      <Alert tone="warn" title="Encryption status could not be loaded">
        Reload the page to try again. While this is unavailable you cannot generate, discard, or
        remove an encryption key from here.
      </Alert>
    );

  const isHsmManaged = rootKey?.encryptionStrategy === RootKeyEncryptionStrategy.HSM;

  const generate = async () => {
    if (!rootKey) return;
    setGenerating(true);
    const rotation = await createRotation
      .mutateAsync({ replaceStaged: Boolean(rootKey.staged) })
      .catch((cause: unknown) => {
        failed("Couldn't generate a new key", cause);
        return null;
      });
    setGenerating(false);
    setGeneratedKey(rotation);
  };

  const discard = async () => {
    if (!rootKey?.staged?.label) return;
    setDiscarding(true);
    const done = await deleteStagedKey.mutateAsync({ label: rootKey.staged.label }).then(
      () => true,
      () => false
    );
    setDiscarding(false);
    if (done) saved("Generated encryption key discarded.");
  };

  const rows: KeyRow[] = [
    ...(rootKey?.staged && page === 1 ? [{ kind: "staged" as const, ...rootKey.staged }] : []),
    ...(rotationsPage?.rotations ?? []).map((entry) => ({ kind: "rotation" as const, ...entry }))
  ];
  const totalCount = rotationsPage?.totalCount ?? 0;

  const columns: DataTableColumn<KeyRow>[] = [
    {
      id: "label",
      header: "Label",
      primary: true,
      grow: true,
      text: keyName,
      render: (row) => {
        if (row.name) return row.name;
        if (row.label) return <Meta mono>{row.label}</Meta>;
        return <Muted>Unlabeled</Muted>;
      },
      secondary: keyIdLine
    },
    {
      id: "activatedAt",
      header: "Active from",
      width: 300,
      render: (row) =>
        row.kind === "staged" ? (
          <Muted>{`Generated ${new Date(row.createdAt).toLocaleString()}`}</Muted>
        ) : (
          new Date(row.activatedAt).toLocaleString()
        )
    },
    {
      id: "status",
      header: "Status",
      width: 200,
      render: (row) => rootKey && <KeyStatus row={row} rootKey={rootKey} />
    }
  ];

  const copyKeyId = async (label: string) => {
    if (await copyText(label, "Couldn't copy the key ID")) saved("Copied key ID");
  };

  const labelItems = (row: KeyRow) => {
    const { label } = row;
    if (!label) return null;
    return (
      <>
        <DropdownMenuItem onSelect={() => setRenaming({ label, name: row.name })}>
          <Icon name="pencil" />
          {row.name ? "Edit label" : "Add label"}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => copyKeyId(label)}>
          <Icon name="copy" />
          Copy key ID
        </DropdownMenuItem>
      </>
    );
  };

  const isExpiringRow = (row: KeyRow) =>
    row.kind === "rotation" && Boolean(rootKey?.expiring) && rootKey?.expiring?.label === row.label;

  return (
    <Stack gap={12}>
      {isHsmManaged && (
        <Alert tone="warn">
          This instance wraps its root key with an HSM, so there is no environment variable to
          rotate. Rotate the key on the HSM itself, or switch the encryption strategy to software
          first.
        </Alert>
      )}
      {rootKey?.expiring && (
        <Alert
          tone="warn"
          title="Root encryption key rotation in progress"
          actions={
            <Button variant="outline" size="sm" onClick={() => setDeactivating(true)}>
              Deactivate now
            </Button>
          }
        >
          The previous key is still active. Once all instances have been migrated to the new
          encryption key it is safe to remove this key.
        </Alert>
      )}
      <SettingsCard
        title="Root encryption keys"
        description="Rotate the key that protects every secret on this instance. Removed keys stay listed so you can tell which archived key a restored backup needs."
        flush
        action={
          <Button
            icon="plus"
            loading={generating}
            disabledReason={
              (isHsmManaged && "Rotate the key on the HSM, or switch to software encryption") ||
              (isPending && "Wait for the root key to load") ||
              undefined
            }
            onClick={generate}
          >
            Generate new key
          </Button>
        }
      >
        <DataTable
          label="Root encryption keys"
          rows={rows}
          columns={columns}
          getRowId={rowId}
          rowLabel={keyName}
          loading={isPending || rotationsPending}
          rowActions={{
            renderMenu: (row) => (
              <>
                {labelItems(row)}
                {row.label && (row.kind === "staged" || isExpiringRow(row)) && (
                  <DropdownMenuSeparator />
                )}
                {row.kind === "staged" && (
                  <DropdownMenuItem
                    variant="destructive"
                    disabledReason={
                      (discarding && "Wait for the discard to finish") ||
                      (!row.label && "This key has no label, so it can't be discarded") ||
                      undefined
                    }
                    description="Never used, so nothing is lost"
                    onSelect={discard}
                  >
                    <Icon name="trash" />
                    Discard generated key
                  </DropdownMenuItem>
                )}
                {isExpiringRow(row) && (
                  <DropdownMenuItem
                    description="Backups taken before the rotation still need it, so keep it archived."
                    onSelect={() => setDeactivating(true)}
                  >
                    <Icon name="lock" />
                    Deactivate old key
                  </DropdownMenuItem>
                )}
              </>
            )
          }}
          empty={<EmptyState size="sm" icon="key" title="No root keys yet" />}
          pagination={
            showPagination(totalCount) ? (
              <Pagination
                label="Root key pages"
                variant="compact"
                page={page}
                onPageChange={setPage}
                total={totalCount}
                pageSize={pageSize}
                pageSizeOptions={[10, 20, 50, 100]}
                onPageSizeChange={(size) => {
                  setPageSize(size);
                  setPage(1);
                }}
              />
            ) : undefined
          }
        />
      </SettingsCard>

      {rootKey?.expiring && (
        <DeactivateKeyDialog
          expiring={rootKey.expiring}
          open={deactivating}
          onOpenChange={setDeactivating}
        />
      )}
      <GeneratedKeyDialog generatedKey={generatedKey} onClose={() => setGeneratedKey(null)} />
      <RenameKeyDialog target={renaming} onClose={() => setRenaming(null)} />
    </Stack>
  );
};
