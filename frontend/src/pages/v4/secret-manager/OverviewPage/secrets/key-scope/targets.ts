import {
  ProjectPermissionActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";

import type { Secret } from "../../secrets-model";
import type { EnvironmentOption, RowContext } from "../overview-cells";

export type KeyAction = "delete" | "comment" | "tags" | "metadata" | "reminder";

export type KeyTarget = {
  environment: EnvironmentOption;
  secret?: Secret;
  block?: string;
};

const permissionScope = (secret: Secret) => ({
  environment: secret.environment,
  secretPath: secret.path,
  secretName: secret.name,
  secretTags: secret.tags.length ? secret.tags : ["*"]
});

const blockOf = (
  secret: Secret,
  action: KeyAction,
  ctx: Pick<RowContext, "writeBlock" | "blockFor" | "pending">
) => {
  if (ctx.writeBlock) return ctx.writeBlock;
  if (action === "reminder" && ctx.pending?.[secret.id] === "create")
    return "Commit the secret to add a reminder";
  if (action === "reminder" && secret.reminder) return "Already has a reminder";
  if (secret.honeyToken)
    return action === "delete"
      ? "Cannot delete honey token secret"
      : "Honey token secrets are managed by Infisical";
  if (secret.managedBy)
    return action === "delete"
      ? "Cannot delete rotated secret"
      : "Rotated secrets are managed by their secret rotation";
  if (action === "delete")
    return ctx.blockFor?.(
      ProjectPermissionSub.Secrets,
      ProjectPermissionSecretActions.Delete,
      permissionScope(secret),
      "delete this secret"
    );
  if (
    action === "tags" &&
    ctx.blockFor?.(
      ProjectPermissionSub.Tags,
      ProjectPermissionActions.Read,
      permissionScope(secret),
      "view tags"
    )
  )
    return "You need permission to view tags";
  return ctx.blockFor?.(
    ProjectPermissionSub.Secrets,
    ProjectPermissionSecretActions.Edit,
    permissionScope(secret),
    "edit this secret"
  );
};

export const keyTargets = ({
  entries,
  environments,
  action,
  ctx,
  importedFrom
}: {
  entries: readonly Secret[];
  environments: readonly EnvironmentOption[];
  action: KeyAction;
  ctx: Pick<RowContext, "writeBlock" | "blockFor" | "pending">;
  importedFrom: (environment: string) => string | undefined;
}): KeyTarget[] =>
  environments.map((environment) => {
    const secret = entries.find((entry) => entry.environment === environment.value);
    if (secret) return { environment, secret, block: blockOf(secret, action, ctx) };
    return {
      environment,
      block: importedFrom(environment.value)
        ? "Imported here, so change it at its source"
        : "Not in this environment"
    };
  });

export const eligibleTargets = (targets: readonly KeyTarget[]) =>
  targets
    .filter((target) => target.secret && !target.block)
    .map((target) => target.environment.value);
