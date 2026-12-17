import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import {
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";

import type { Secret } from "../../secrets-model";
import type { EnvironmentOption, RowContext } from "../overview-cells";
import { KeyEnvironmentTargets } from "./environment-targets";
import { eligibleTargets, keyTargets } from "./targets";
import { useKeyEntries } from "./use-key-entries";

export type KeyDeleteScope = {
  environments: EnvironmentOption[];
  ctx: Pick<RowContext, "writeBlock" | "blockFor">;
  importedFrom: (environment: string, key: string) => string | undefined;
  complete: boolean;
};

export function KeyDeleteContent({
  entries,
  scope,
  projectId,
  path,
  running,
  onConfirm
}: {
  entries: Secret[];
  scope: KeyDeleteScope;
  projectId: string;
  path: string;
  running: boolean;
  onConfirm: (secrets: Secret[]) => void;
}) {
  const { name } = entries[0];
  const resolved = useKeyEntries({
    entries,
    environments: scope.environments.map((environment) => environment.value),
    complete: scope.complete
  });
  const targets = keyTargets({
    entries: resolved ?? [],
    environments: scope.environments,
    action: "delete",
    ctx: scope.ctx,
    importedFrom: (environment) => scope.importedFrom(environment, name)
  });
  const [choice, setChoice] = useState<string[]>();
  const chosen = new Set(choice ?? eligibleTargets(targets));
  const picked = targets.filter((target) => target.secret && chosen.has(target.environment.value));
  const selected = picked.flatMap((target) => (target.secret ? [target.secret] : []));
  let title = `Delete ${name}?`;
  if (picked.length === 1) title = `Delete ${name} from ${picked[0].environment.label}?`;
  else if (picked.length > 1) title = `Delete ${name} from ${picked.length} environments?`;
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>This cannot be undone.</DialogDescription>
      </DialogHeader>
      {resolved && (
        <KeyEnvironmentTargets
          name={name}
          projectId={projectId}
          path={path}
          targets={targets}
          value={[...chosen]}
          onChange={setChoice}
        />
      )}
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="ghost">Cancel</Button>
        </DialogClose>
        <Button
          variant="destructive"
          loading={running || !resolved}
          disabledReason={selected.length ? undefined : "Select at least one environment"}
          onClick={() => onConfirm(selected)}
        >
          Delete
        </Button>
      </DialogFooter>
    </>
  );
}
