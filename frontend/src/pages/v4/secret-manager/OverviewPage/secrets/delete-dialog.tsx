import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { List, ListRow } from "@infisical/cipher/ui/list";

import { useV4Adapter } from "../../../data/adapters";
import {
  type DeleteOutcome,
  type DeleteTarget,
  formatList,
  outcomeKey,
  targetNoun
} from "./delete-targets";
import { environmentLabel } from "./flows/shared";
import { KeyDeleteContent, type KeyDeleteScope } from "./key-scope/key-delete-content";

const STATUS_TEXT: Record<DeleteOutcome["status"], string> = {
  deleted: "Deleted",
  held: "Change request opened",
  failed: "Failed"
};

function EnvironmentLine({
  environment,
  targets,
  projectId,
  path,
  outcome,
  showNames
}: {
  showNames: boolean;
  environment: string;
  targets: DeleteTarget[];
  projectId: string;
  path: string;
  outcome?: DeleteOutcome;
}) {
  const hasSecrets = targets.some((target) => target.kind === "secret");
  const policy = useV4Adapter("approvalPolicies").useFolderChangePolicy({
    projectId,
    environment,
    secretPath: path,
    enabled: hasSecrets && !outcome
  });
  const label = environmentLabel(environment);
  const names = [...new Set(targets.map((target) => target.name))];
  return (
    <ListRow
      value={environment}
      label={label}
      title={label}
      description={showNames ? formatList(names) : undefined}
      badge={
        !outcome && hasSecrets && policy.data ? (
          <Badge tone="warn">Needs approval</Badge>
        ) : undefined
      }
      meta={outcome && STATUS_TEXT[outcome.status]}
      error={outcome?.status === "failed" ? outcome.message : undefined}
    />
  );
}

type DeleteDialogProps = {
  targets?: DeleteTarget[];
  keyScope?: KeyDeleteScope;
  outcomes: DeleteOutcome[];
  running: boolean;
  single: boolean;
  projectId: string;
  path: string;
  onClose: () => void;
  onConfirm: (targets: DeleteTarget[]) => void;
};

function TargetsContent({
  targets,
  outcomes,
  running,
  single,
  projectId,
  path,
  onConfirm
}: Omit<DeleteDialogProps, "keyScope" | "onClose">) {
  const pending = targets ?? [];
  const names = [...new Set(pending.map((target) => target.name))];
  const environments = [...new Set(pending.map((target) => target.environment))];
  const failed = outcomes.some((outcome) => outcome.status === "failed");
  const managed = pending.some(
    (target) => target.kind === "secret" && (target.managedBy || target.honeyToken)
  );
  const scope =
    single && environments.length === 1
      ? ""
      : ` from ${environments.length === 1 ? environmentLabel(environments[0]) : `${environments.length} environments`}`;
  const subject =
    names.length === 1 ? names[0] : `${names.length} ${targetNoun(pending, names.length)}`;
  const lines: {
    key: string;
    environment: string;
    targets: DeleteTarget[];
    outcome?: DeleteOutcome;
  }[] = outcomes.length
    ? outcomes.map((outcome) => ({
        key: outcomeKey(outcome),
        environment: outcome.environment,
        targets: outcome.targets,
        outcome
      }))
    : environments.map((environment) => ({
        key: environment,
        environment,
        targets: pending.filter((target) => target.environment === environment)
      }));
  return (
    <>
      <DialogHeader>
        <DialogTitle>{failed ? "Some deletes failed" : `Delete ${subject}${scope}?`}</DialogTitle>
        <DialogDescription>
          {failed
            ? "Retry sends only the deletes that failed."
            : `${pending.some((target) => target.kind === "folder") ? "Folders are deleted with everything inside them. " : ""}This cannot be undone.`}
        </DialogDescription>
      </DialogHeader>
      <List label="Environments" variant="divided" size="sm">
        {lines.map((line) => (
          <EnvironmentLine
            key={line.key}
            environment={line.environment}
            targets={line.targets}
            projectId={projectId}
            path={path}
            outcome={line.outcome}
            showNames={names.length > 1 || outcomes.length > 0}
          />
        ))}
      </List>
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="ghost">{failed ? "Close" : "Cancel"}</Button>
        </DialogClose>
        <Button
          variant="destructive"
          loading={running}
          disabledReason={
            managed
              ? "Rotated secrets are managed by their secret rotation. Delete the rotation instead."
              : undefined
          }
          onClick={() => onConfirm(pending)}
        >
          {failed ? "Retry" : "Delete"}
        </Button>
      </DialogFooter>
    </>
  );
}

export function DeleteDialog(props: DeleteDialogProps) {
  const { targets, keyScope, outcomes, running, projectId, path, onClose, onConfirm } = props;
  const secrets = (targets ?? []).flatMap((target) => (target.kind === "secret" ? [target] : []));
  return (
    <Dialog
      open={Boolean(targets)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent pending={running}>
        {keyScope && secrets.length && !outcomes.length ? (
          <KeyDeleteContent
            entries={secrets}
            scope={keyScope}
            projectId={projectId}
            path={path}
            running={running}
            onConfirm={onConfirm}
          />
        ) : (
          <TargetsContent {...props} />
        )}
      </DialogContent>
    </Dialog>
  );
}
