import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { List, ListRow } from "@infisical/cipher/ui/list";

import { useV4Adapter } from "../../../data/adapters";
import type { Resource } from "../secrets-model";
import { environmentLabel } from "./flows/shared";

export type DeleteTarget = Extract<Resource, { kind: "secret" | "folder" }>;
export type DeleteOutcome = {
  environment: string;
  targets: DeleteTarget[];
  status: "deleted" | "held" | "failed";
  message?: string;
  held?: { environment: string; path: string; requestId?: string }[];
};

const STATUS_TEXT: Record<DeleteOutcome["status"], string> = {
  deleted: "Deleted",
  held: "Change request opened",
  failed: "Failed"
};

const listFormat = new Intl.ListFormat("en");
export const formatList = (items: string[]) => listFormat.format(items);

export const targetNoun = (targets: { kind: Resource["kind"] }[], count: number) => {
  const kinds = new Set(targets.map((target) => target.kind));
  if (kinds.size > 1) return count === 1 ? "item" : "items";
  if (kinds.has("folder")) return count === 1 ? "folder" : "folders";
  return count === 1 ? "secret" : "secrets";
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

export function DeleteDialog({
  targets,
  outcomes,
  running,
  single,
  projectId,
  path,
  onClose,
  onConfirm
}: {
  targets?: DeleteTarget[];
  outcomes: DeleteOutcome[];
  running: boolean;
  single: boolean;
  projectId: string;
  path: string;
  onClose: () => void;
  onConfirm: (targets: DeleteTarget[]) => void;
}) {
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
  const lines = [
    ...new Set([...outcomes.map((outcome) => outcome.environment), ...environments])
  ].map((environment) => {
    const outcome = outcomes.find((entry) => entry.environment === environment);
    const waiting = pending.filter((target) => target.environment === environment);
    return { environment, targets: waiting.length ? waiting : (outcome?.targets ?? []), outcome };
  });
  const showList = !single || environments.length > 1 || outcomes.length > 0;
  return (
    <Dialog
      open={Boolean(targets)}
      onOpenChange={(open) => {
        if (!open && !running) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{failed ? "Some deletes failed" : `Delete ${subject}${scope}?`}</DialogTitle>
          <DialogDescription>
            {failed
              ? "Retry sends only the environments that failed."
              : `${pending.some((target) => target.kind === "folder") ? "Folders are deleted with everything inside them. " : ""}This cannot be undone.`}
          </DialogDescription>
        </DialogHeader>
        {showList && (
          <List label="Environments" variant="divided" size="sm">
            {lines.map((line) => (
              <EnvironmentLine
                key={line.environment}
                environment={line.environment}
                targets={line.targets}
                projectId={projectId}
                path={path}
                outcome={line.outcome}
                showNames={names.length > 1}
              />
            ))}
          </List>
        )}
        <DialogFooter>
          <Button
            variant="outline"
            disabledReason={running ? "Wait for the delete to finish" : undefined}
            onClick={onClose}
          >
            {failed ? "Close" : "Cancel"}
          </Button>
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
      </DialogContent>
    </Dialog>
  );
}
