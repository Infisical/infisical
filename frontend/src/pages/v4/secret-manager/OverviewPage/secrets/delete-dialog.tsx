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
import {
  type DeleteView,
  type KeyDeleteScope,
  useKeyDeleteView
} from "./key-scope/key-delete-view";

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

const targetsView = ({
  targets,
  outcomes,
  single,
  projectId,
  path,
  onConfirm
}: Omit<DeleteDialogProps, "keyScope" | "onClose" | "running">): DeleteView => {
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
  return {
    title: failed ? "Some deletes failed" : `Delete ${subject}${scope}?`,
    description: failed
      ? "Retry sends only the deletes that failed."
      : `${pending.some((target) => target.kind === "folder") ? "Folders are deleted with everything inside them. " : ""}This cannot be undone.`,
    body: (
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
    ),
    confirm: {
      label: failed ? "Retry" : "Delete",
      block: managed
        ? "Rotated secrets are managed by their secret rotation. Delete the rotation instead."
        : undefined,
      onClick: () => onConfirm(pending)
    }
  };
};

export function DeleteDialog(props: DeleteDialogProps) {
  const { targets, keyScope, outcomes, running, projectId, path, onClose, onConfirm } = props;
  const keyView = useKeyDeleteView({
    entries: (targets ?? []).flatMap((target) => (target.kind === "secret" ? [target] : [])),
    scope: outcomes.length ? undefined : keyScope,
    projectId,
    path,
    onConfirm
  });
  const view = keyView ?? targetsView(props);
  const failed = outcomes.some((outcome) => outcome.status === "failed");
  return (
    <Dialog
      open={Boolean(targets)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent pending={running}>
        <DialogHeader>
          <DialogTitle>{view.title}</DialogTitle>
          <DialogDescription>{view.description}</DialogDescription>
        </DialogHeader>
        {view.body}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="ghost">{failed ? "Close" : "Cancel"}</Button>
          </DialogClose>
          <Button
            variant="destructive"
            loading={running || view.confirm.loading}
            disabledReason={view.confirm.block}
            onClick={view.confirm.onClick}
          >
            {view.confirm.label}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
