import { useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Stack } from "@infisical/cipher/ui/layout";
import { Progress } from "@infisical/cipher/ui/progress";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import { StatusText } from "@infisical/cipher/ui/text";

import {
  formatReencryptionPercent,
  getInternalRootKeyRotationState,
  InternalRootKeyRotationPhase
} from "@app/helpers/internalRootKeyRotation";
import type {
  TInternalRootKeyGeneration,
  TInternalRootKeyReencryptionProgress
} from "@app/hooks/api/admin/types";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";

type Confirming = "rotate" | "reencrypt" | "remove";

const GenerationStatus = ({
  generation,
  reencryptionComplete
}: {
  generation: TInternalRootKeyGeneration;
  reencryptionComplete: boolean;
}) => {
  switch (generation.status) {
    case "staged":
      return (
        <StatusText tone="neutral" icon="hourglass">
          Staged
        </StatusText>
      );
    case "active":
      return (
        <StatusText tone="ok" icon="check-c">
          Active
        </StatusText>
      );
    case "retiring":
      return reencryptionComplete ? (
        <StatusText tone="warn" icon="trash">
          Ready to remove
        </StatusText>
      ) : (
        <StatusText tone="warn" icon="clock">
          Retiring
        </StatusText>
      );
    default:
      return (
        <StatusText tone="neutral" icon="x">
          Removed
        </StatusText>
      );
  }
};

const formatDate = (value: string | null) => (value ? new Date(value).toLocaleString() : null);

const PhaseBanner = ({
  phase,
  progress
}: {
  phase: InternalRootKeyRotationPhase;
  progress: TInternalRootKeyReencryptionProgress;
}) => {
  switch (phase) {
    case InternalRootKeyRotationPhase.Staged:
      return (
        <Alert band tone="info" title="Restart Infisical to apply the new root key">
          The new root key takes effect when every instance restarts. Redeploy Infisical with a
          rolling restart. Until then, every instance keeps using the current root key.
        </Alert>
      );
    case InternalRootKeyRotationPhase.ReencryptionNotStarted:
      return (
        <Alert band tone="warn" title="Re-encrypt values with the new root key">
          Re-encryption moves existing values from the previous root key to the current one. Start
          it only after every instance has restarted on the new root key.
        </Alert>
      );
    case InternalRootKeyRotationPhase.Reencrypting: {
      const meter = (
        <Progress
          label="Values re-encrypted"
          valueLabel={`${formatReencryptionPercent(progress.progress)} (approximate)`}
          value={Math.min(100, Math.max(0, progress.progress))}
          tone={progress.lastError ? "bad" : "ink"}
        />
      );
      if (progress.lastError)
        return (
          <Alert band tone="bad" title="Re-encryption stopped">
            <Stack gap={12} style={{ marginBlockEnd: 12 }}>
              <span>{progress.lastError}</span>
              <span>
                Fix the cause, then start re-encryption again to continue from where it stopped.
              </span>
              {meter}
            </Stack>
          </Alert>
        );
      return (
        <Alert band tone="info" title="Re-encrypting values">
          <Stack gap={12} style={{ marginBlockEnd: 12 }}>
            <span>
              Re-encryption runs in the background, so you can leave this page while it finishes.
            </span>
            {meter}
          </Stack>
        </Alert>
      );
    }
    case InternalRootKeyRotationPhase.ReadyToRemove:
      return (
        <Alert band tone="ok" title="Re-encryption complete">
          Every value uses the current root key, so the previous root key is no longer needed.
          Remove it to finish the rotation.
        </Alert>
      );
    default:
      return null;
  }
};

export const InternalRootKeySection = () => {
  const admin = useV4Adapter("admin");
  const {
    data: generations,
    isPending: generationsPending,
    error: generationsError
  } = admin.useInternalRootKeyGenerations();
  const {
    data: progress,
    isPending: progressPending,
    error: progressError
  } = admin.useInternalRootKeyReencryptionProgress();
  const createRotation = admin.useCreateInternalRootKeyRotation();
  const startReencryption = admin.useStartInternalRootKeyReencryption();
  const retire = admin.useRetireInternalRootKey();
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  // Kept after the dialog closes so its text doesn't change while it animates out.
  const [removingVersion, setRemovingVersion] = useState<number | null>(null);
  const [pending, setPending] = useState(false);

  if (
    generationsError ||
    progressError ||
    (!generationsPending && !generations) ||
    (!progressPending && !progress)
  )
    return (
      <Alert tone="warn" title="Internal encryption root key status could not be loaded">
        Reload the page to try again. While this is unavailable you cannot rotate the internal
        encryption root key from here.
      </Alert>
    );

  const state =
    generations && progress ? getInternalRootKeyRotationState(generations, progress) : null;
  const reencryptionComplete = progress?.status === "complete";

  const run = async (action: () => Promise<unknown>, success: string, failure: string) => {
    setPending(true);
    try {
      await action();
    } catch (error) {
      failed(failure, error);
      setPending(false);
      return;
    }
    setPending(false);
    setConfirming(null);
    saved(success);
  };

  const confirm = () => {
    if (confirming === "rotate")
      return run(
        () => createRotation.mutateAsync(),
        "Root key rotation started. Restart every instance to apply it.",
        "Couldn't rotate the root key"
      );
    if (confirming === "reencrypt")
      return run(
        () => startReencryption.mutateAsync(),
        "Re-encryption started",
        "Couldn't start re-encryption"
      );
    if (confirming === "remove" && removingVersion !== null)
      return run(
        () => retire.mutateAsync({ version: removingVersion }),
        "Previous root key removed",
        "Couldn't remove the previous root key"
      );
    return undefined;
  };

  const phaseAction = () => {
    if (!state)
      return (
        <Button icon="sync" disabledReason="Wait for the root key status to load">
          Rotate root key
        </Button>
      );
    switch (state.phase) {
      case InternalRootKeyRotationPhase.Idle:
        return (
          <Button icon="sync" onClick={() => setConfirming("rotate")}>
            Rotate root key
          </Button>
        );
      case InternalRootKeyRotationPhase.ReencryptionNotStarted:
        return (
          <Button icon="arrow-right-left" onClick={() => setConfirming("reencrypt")}>
            Start re-encryption
          </Button>
        );
      case InternalRootKeyRotationPhase.Reencrypting:
        return progress?.lastError ? (
          <Button icon="arrow-right-left" onClick={() => setConfirming("reencrypt")}>
            Start re-encryption
          </Button>
        ) : null;
      case InternalRootKeyRotationPhase.ReadyToRemove:
        return (
          <Button
            variant="destructive"
            icon="trash"
            onClick={() => {
              setRemovingVersion(state.retiringVersion);
              setConfirming("remove");
            }}
          >
            Remove previous key
          </Button>
        );
      default:
        return null;
    }
  };

  const columns: DataTableColumn<TInternalRootKeyGeneration>[] = [
    {
      id: "version",
      header: "Root key",
      primary: true,
      grow: true,
      text: (row) => `Version ${row.version}`,
      render: (row) => `Version ${row.version}`
    },
    {
      id: "status",
      header: "Status",
      width: 200,
      render: (row) => (
        <GenerationStatus generation={row} reencryptionComplete={reencryptionComplete} />
      )
    },
    {
      id: "activatedAt",
      header: "Activated",
      width: 240,
      render: (row) => formatDate(row.activatedAt)
    },
    {
      id: "retiredAt",
      header: "Removed",
      width: 240,
      render: (row) => formatDate(row.retiredAt)
    }
  ];

  return (
    <>
      <SettingsCard
        title="Internal encryption root key"
        description="Infisical generates this key and encrypts the KMS key of every organization and project with it. Rotate it if it may have leaked or your compliance program requires it. It is separate from the root encryption keys above, which you set in the environment."
        flush
        action={phaseAction()}
      >
        {state && progress && <PhaseBanner phase={state.phase} progress={progress} />}
        <DataTable
          label="Internal encryption root keys"
          rows={generations ?? []}
          columns={columns}
          getRowId={(row) => String(row.version)}
          rowLabel={(row) => `Root key version ${row.version}`}
          loading={generationsPending || progressPending}
          empty={<EmptyState size="sm" icon="key" title="No internal root keys yet" />}
        />
      </SettingsCard>

      <AlertDialog
        open={confirming === "rotate"}
        onOpenChange={(open) => !open && setConfirming(null)}
      >
        <AlertDialogContent icon="sync" pending={pending}>
          <AlertDialogHeader>
            <AlertDialogTitle>Rotate the internal encryption root key</AlertDialogTitle>
            <AlertDialogDescription>
              Infisical generates a new root key, which takes effect when every instance restarts. A
              started rotation cannot be cancelled. Don&apos;t start it during a rolling upgrade of
              Infisical.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button loading={pending} onClick={confirm}>
              Rotate root key
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={confirming === "reencrypt"}
        onOpenChange={(open) => !open && setConfirming(null)}
      >
        <AlertDialogContent icon="arrow-right-left" pending={pending}>
          <AlertDialogHeader>
            <AlertDialogTitle>Start re-encryption</AlertDialogTitle>
            <AlertDialogDescription>
              Start it only after every instance has restarted on the new root key and the rolling
              deploy has finished. An instance that has not restarted keeps writing values with the
              previous key, and removing the previous key later would make those values unreadable.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button loading={pending} onClick={confirm}>
              Start re-encryption
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={confirming === "remove"}
        onOpenChange={(open) => !open && setConfirming(null)}
      >
        <AlertDialogContent tone="danger" icon="trash" pending={pending}>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove the previous root key</AlertDialogTitle>
            <AlertDialogDescription>
              {`Root key version ${removingVersion ?? ""} is removed for good. Instances stop loading it on their next restart. This cannot be undone.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button variant="destructive" loading={pending} onClick={confirm}>
              Remove previous key
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
