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
import { List, ListRow } from "@infisical/cipher/ui/list";
import { MiddleTruncate } from "@infisical/cipher/ui/middle-truncate";
import { SmallText } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";

import { SECRET_SYNC_MAP } from "@app/helpers/secretSyncs";
import type { ProjectSecretsImportedBy, UsedBySecretSyncs } from "@app/hooks/api/dashboard/types";
import type { SecretSync } from "@app/hooks/api/secretSyncs/enums";

import { ResourceKindIcon } from "../../../resource-kind-icon";
import { environments as projectEnvironments, type Resource } from "../../secrets-model";
import { childPath, environmentLabel } from "../flows/shared";
import type { LocalSecretSync } from "../secret-sync/sync-model";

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

const syncEffect = (destination: string, sync?: LocalSecretSync, sourceDeleted = false) => {
  const name = SECRET_SYNC_MAP[destination as SecretSync]?.name ?? destination;
  if (sourceDeleted) return `Stops syncing, and ${name} keeps its copies`;
  if (!sync) return `May be removed from ${name}`;
  if (sync.syncOptions?.disableSecretDeletion) return `${name} keeps its copy`;
  if (!sync.autoSync) return `Removed from ${name} on the next sync`;
  return `Removed from ${name}`;
};

const folderPathOf = (folder: Target) => childPath(folder.path, folder.name);
const isWithin = (path: string, root: string) =>
  root === "/" || path === root || path.startsWith(`${root}/`);

const syncCovers = (sync: LocalSecretSync, target: Target) => {
  if (sync.environment !== target.environment) return false;
  if (target.kind === "secret")
    return (
      sync.path === target.path ||
      Boolean(sync.includeAllSubFolders && isWithin(target.path, sync.path))
    );
  const folderPath = folderPathOf(target);
  return (
    isWithin(sync.path, folderPath) ||
    Boolean(sync.includeAllSubFolders && isWithin(folderPath, sync.path))
  );
};

const findAffected = (
  targets: Target[],
  usedBySecretSyncs: UsedBySecretSyncs[],
  importedByEnvs: { environment: string; importedBy: ProjectSecretsImportedBy[] }[],
  syncs: LocalSecretSync[]
): Affected[] => {
  const secrets = targets.filter((target) => target.kind === "secret");
  const secretEnvironments = new Set(secrets.map((secret) => secret.environment));
  const deleted = (environment: string, name: string) =>
    secrets.some((secret) => secret.environment === environment && secret.name === name);
  const location = (environment: string, path: string) =>
    `${environmentLabel(environment)} ${path}`;

  const imports = new Map<string, Affected>();
  const references = new Map<string, Affected & { keys: Set<string> }>();
  importedByEnvs
    .filter(({ environment }) => secretEnvironments.has(environment))
    .forEach(({ importedBy }) =>
      importedBy.forEach((entry) => {
        const project = entry.project ? `${entry.project.name}: ` : "";
        const scope = `${entry.project?.id ?? ""}:${entry.environment.slug}`;
        entry.folders.forEach((folder) => {
          const where = `${project}${entry.environment.name} ${folder.name}`;
          if (folder.isImported)
            imports.set(`import:${scope}:${folder.name}`, {
              id: `import:${scope}:${folder.name}`,
              kind: "import",
              name: where,
              location: "Secret import",
              effect: "Stops importing these secrets"
            });
          folder.secrets
            ?.filter((secret) => deleted(secret.referencedSecretEnv, secret.referencedSecretKey))
            .forEach((secret) => {
              const id = `reference:${scope}:${folder.name}:${secret.secretId}`;
              const existing = references.get(id);
              if (existing) existing.keys.add(secret.referencedSecretKey);
              else
                references.set(id, {
                  id,
                  kind: "reference",
                  name: secret.secretId,
                  location: where,
                  effect: "",
                  keys: new Set([secret.referencedSecretKey])
                });
            });
        });
      })
    );

  const affectedSyncs = new Map<string, Affected>();
  syncs
    .filter((sync) => targets.some((target) => syncCovers(sync, target)))
    .forEach((sync) =>
      affectedSyncs.set(sync.id, {
        id: `sync:${sync.id}`,
        kind: "sync",
        name: sync.name,
        location: location(sync.environment, sync.path),
        effect: syncEffect(
          sync.destination,
          sync,
          targets.some(
            (target) =>
              target.kind === "folder" &&
              target.environment === sync.environment &&
              isWithin(sync.path, folderPathOf(target))
          )
        )
      })
    );
  usedBySecretSyncs
    .filter((sync) => secretEnvironments.has(sync.environment) && !affectedSyncs.has(sync.id))
    .forEach((sync) =>
      affectedSyncs.set(sync.id, {
        id: `sync:${sync.id}`,
        kind: "sync",
        name: sync.name,
        location: location(sync.environment, sync.path),
        effect: syncEffect(
          sync.destination,
          syncs.find((local) => local.id === sync.id)
        )
      })
    );

  return [
    ...imports.values(),
    ...[...references.values()].map(({ keys, ...reference }) => ({
      ...reference,
      effect: `${listFormat.format([...keys])} ${keys.size === 1 ? "reference breaks" : "references break"}`
    })),
    ...affectedSyncs.values()
  ];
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
      <DialogContent size={affected.length ? "lg" : "sm"}>
        <DialogHeader>
          <DialogTitle>{targets ? titleFor(targets) : ""}</DialogTitle>
          <DialogDescription>
            {`Deletes from ${listFormat.format(environments.map((environment) => environmentLabel(environment)))}.`}
            {hasFolders && " Folders are deleted with everything inside them."}
            {" This cannot be undone."}
          </DialogDescription>
        </DialogHeader>
        {affected.length > 0 && (
          <List label="Affected resources" title="Affected resources" size="sm">
            {affected.map((item) => (
              <ListRow
                key={item.id}
                value={item.id}
                label={item.name}
                media={<AffectedIcon kind={item.kind} />}
                title={
                  <Tooltip content={item.name}>
                    <MiddleTruncate title={false} tabIndex={0}>
                      {item.name}
                    </MiddleTruncate>
                  </Tooltip>
                }
                description={item.location}
              >
                <SmallText>{item.effect}</SmallText>
              </ListRow>
            ))}
          </List>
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
