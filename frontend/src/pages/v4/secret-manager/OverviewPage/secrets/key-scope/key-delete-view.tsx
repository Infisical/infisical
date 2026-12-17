import { type ReactNode, useState } from "react";

import type { Secret } from "../../secrets-model";
import type { EnvironmentOption, RowContext } from "../overview-cells";
import { KeyEnvironmentTargets } from "./environment-targets";
import { KeyLookupError, LOOKUP_BLOCK } from "./lookup-error";
import { eligibleTargets, keyTargets } from "./targets";
import { useKeyEntries } from "./use-key-entries";

export type KeyDeleteScope = {
  environments: EnvironmentOption[];
  ctx: Pick<RowContext, "writeBlock" | "blockFor">;
  importedFrom: (environment: string, key: string) => string | undefined;
  complete: boolean;
};

export type DeleteView = {
  title: string;
  description: string;
  body: ReactNode;
  confirm: { label: string; block?: string; loading?: boolean; onClick: () => void };
};

export const useKeyDeleteView = ({
  entries,
  scope,
  projectId,
  path,
  onConfirm
}: {
  entries: Secret[];
  scope?: KeyDeleteScope;
  projectId: string;
  path: string;
  onConfirm: (secrets: Secret[]) => void;
}): DeleteView | undefined => {
  const active = scope ? entries : [];
  const name = active[0]?.name ?? "";
  const lookup = useKeyEntries({
    entries: active,
    environments: (scope?.environments ?? []).map((environment) => environment.value),
    complete: scope?.complete ?? true
  });
  const selection = active.map((entry) => entry.id).join(",");
  const [choice, setChoice] = useState<{ selection: string; value: string[] }>();
  if (!scope || !active.length) {
    if (choice) setChoice(undefined);
    return undefined;
  }
  const resolved = lookup.entries;
  const targets = keyTargets({
    entries: resolved ?? [],
    environments: scope.environments,
    action: "delete",
    ctx: scope.ctx,
    importedFrom: (environment) => scope.importedFrom(environment, name)
  });
  const chosen = new Set(choice?.selection === selection ? choice.value : eligibleTargets(targets));
  const picked = targets.filter((target) => target.secret && chosen.has(target.environment.value));
  const selected = picked.flatMap((target) => (target.secret ? [target.secret] : []));
  let title = `Delete ${name}?`;
  if (picked.length === 1) title = `Delete ${name} from ${picked[0].environment.label}?`;
  else if (picked.length > 1) title = `Delete ${name} from ${picked.length} environments?`;
  let confirmBlock: string | undefined;
  if (lookup.failed) confirmBlock = LOOKUP_BLOCK;
  else if (!selected.length) confirmBlock = "Select at least one environment";
  return {
    title,
    description: "This cannot be undone.",
    body: lookup.failed ? (
      <KeyLookupError name={name} lookup={lookup} />
    ) : (
      resolved && (
        <KeyEnvironmentTargets
          name={name}
          projectId={projectId}
          path={path}
          targets={targets}
          value={[...chosen]}
          onChange={(value) => setChoice({ selection, value })}
        />
      )
    ),
    confirm: {
      label: "Delete",
      block: confirmBlock,
      loading: !resolved && !lookup.failed,
      onClick: () => onConfirm(selected)
    }
  };
};
