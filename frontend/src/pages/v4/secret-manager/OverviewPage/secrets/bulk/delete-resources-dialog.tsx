import { Button } from "@infisical/cipher/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Icon } from "@infisical/cipher/ui/icon";
import { MiddleTruncate } from "@infisical/cipher/ui/middle-truncate";
import { Eyebrow, SmallText } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";

import { SECRET_SYNC_MAP } from "@app/helpers/secretSyncs";
import type { ProjectSecretsImportedBy, UsedBySecretSyncs } from "@app/hooks/api/dashboard/types";
import type { SecretSync } from "@app/hooks/api/secretSyncs/enums";

import { ResourceKindIcon } from "../../../resource-kind-icon";
import { environments as projectEnvironments, type Resource } from "../../secrets-model";
import { environmentLabel } from "../flows/shared";
import type { LocalSecretSync } from "../secret-sync/sync-model";

import styles from "./bulk-dialogs.module.css";

type Target = Extract<Resource, { kind: "secret" | "folder" }>;

type Affected = {
  id: string;
  kind: "sync" | "import" | "reference";
  name: string;
  location: string;
  effect: string;
};

const listFormat = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

const titleFor = (targets: Target[]) => {
  const names = [...new Set(targets.map((target) => target.name))];
  if (names.length === 1) return `Delete ${names[0]}?`;
  const kinds = new Set(targets.map((target) => target.kind));
  if (kinds.size > 1) return `Delete ${names.length} resources?`;
  return `Delete ${names.length} ${kinds.has("folder") ? "folders" : "secrets"}?`;
};

const syncEffect = (sync: UsedBySecretSyncs, local?: LocalSecretSync) => {
  const destination = SECRET_SYNC_MAP[sync.destination as SecretSync]?.name ?? sync.destination;
  if (local?.syncOptions?.disableSecretDeletion) return `${destination} keeps its copy`;
  if (local && !local.autoSync) return `Removed from ${destination} on the next sync`;
  return `Removed from ${destination}`;
};

const findAffected = (
  targets: Target[],
  usedBySecretSyncs: UsedBySecretSyncs[],
  importedByEnvs: { environment: string; importedBy: ProjectSecretsImportedBy[] }[],
  syncs: LocalSecretSync[]
): Affected[] => {
  const secrets = targets.filter((target) => target.kind === "secret");
  const environments = new Set(secrets.map((secret) => secret.environment));
  const deleted = (environment: string, name: string) =>
    secrets.some((secret) => secret.environment === environment && secret.name === name);
  const location = (environment: string, path: string) =>
    `${environmentLabel(environment)} ${path}`;

  const affected: Affected[] = [];
  importedByEnvs
    .filter(({ environment }) => environments.has(environment))
    .forEach(({ importedBy }) =>
      importedBy.forEach((entry) => {
        const project = entry.project ? `${entry.project.name}: ` : "";
        entry.folders.forEach((folder) => {
          if (folder.isImported)
            affected.push({
              id: `import:${entry.project?.id ?? ""}:${entry.environment.slug}:${folder.name}`,
              kind: "import",
              name: `${project}${entry.environment.name} ${folder.name}`,
              location: "Secret import",
              effect: "Stops importing these secrets"
            });
          folder.secrets
            ?.filter((secret) => deleted(secret.referencedSecretEnv, secret.referencedSecretKey))
            .forEach((secret) =>
              affected.push({
                id: `reference:${entry.project?.id ?? ""}:${entry.environment.slug}:${folder.name}:${secret.secretId}`,
                kind: "reference",
                name: secret.secretId,
                location: `${project}${entry.environment.name} ${folder.name}`,
                effect: `${secret.referencedSecretKey} reference breaks`
              })
            );
        });
      })
    );
  usedBySecretSyncs
    .filter((sync) => environments.has(sync.environment))
    .forEach((sync) =>
      affected.push({
        id: `sync:${sync.id}`,
        kind: "sync",
        name: sync.name,
        location: location(sync.environment, sync.path),
        effect: syncEffect(
          sync,
          syncs.find((local) => local.id === sync.id)
        )
      })
    );
  return affected;
};

function AffectedIcon({ kind }: { kind: Affected["kind"] }) {
  if (kind === "sync") return <Icon name="sync" label="Secret sync" />;
  return (
    <ResourceKindIcon
      kind={kind === "import" ? "import" : "secret"}
      label={kind === "import" ? "Secret import" : "Secret reference"}
    />
  );
}

export function DeleteResourcesDialog({
  targets,
  usedBySecretSyncs = [],
  importedByEnvs = [],
  syncs,
  onClose,
  onConfirm
}: {
  targets?: Target[];
  usedBySecretSyncs?: UsedBySecretSyncs[];
  importedByEnvs?: { environment: string; importedBy: ProjectSecretsImportedBy[] }[];
  syncs: LocalSecretSync[];
  onClose: () => void;
  onConfirm: (targets: Target[]) => void;
}) {
  const environments = projectEnvironments
    .map((environment) => environment.value)
    .filter((environment) => targets?.some((target) => target.environment === environment));
  const hasFolders = targets?.some((target) => target.kind === "folder");
  const affected = targets ? findAffected(targets, usedBySecretSyncs, importedByEnvs, syncs) : [];
  return (
    <Dialog
      open={Boolean(targets)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className={affected.length ? styles.deleteDialog : undefined}>
        <DialogHeader>
          <DialogTitle>{targets ? titleFor(targets) : ""}</DialogTitle>
          <DialogDescription>
            {`Deletes from ${listFormat.format(environments.map((environment) => environmentLabel(environment)))}.`}
            {hasFolders && " Folders are deleted with everything inside them."}
            {" This cannot be undone."}
          </DialogDescription>
        </DialogHeader>
        {affected.length > 0 && (
          <div className={styles.stackTight}>
            <Eyebrow>Affected resources</Eyebrow>
            <ul className={styles.affectedList}>
              {affected.map((item) => (
                <li key={item.id} className={styles.affectedItem}>
                  <span className={styles.affectedIcon}>
                    <AffectedIcon kind={item.kind} />
                  </span>
                  <span className={styles.affectedName}>
                    <Tooltip content={item.name}>
                      <MiddleTruncate title={false} tabIndex={0}>
                        {item.name}
                      </MiddleTruncate>
                    </Tooltip>
                    <SmallText muted truncate>
                      {item.location}
                    </SmallText>
                  </span>
                  <SmallText className={styles.affectedEffect}>{item.effect}</SmallText>
                </li>
              ))}
            </ul>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={() => targets && onConfirm(targets)}>
            Delete
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
