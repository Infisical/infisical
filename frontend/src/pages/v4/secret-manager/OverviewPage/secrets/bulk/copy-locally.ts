import {
  chunkCopySecretIds,
  type CopySecretsRequestGroup,
  joinCopyPath
} from "@app/helpers/copySecrets";
import type { CopySecretsAttributes, CopySecretsSource } from "@app/helpers/copySecrets.types";

import { type LoadedValues, valueKey } from "../../bridge/view-model";
import { readableValue, type Resource, type Secret } from "../../secrets-model";
import { folderExists } from "../flows/shared";

export const toSource = (secret: Secret): CopySecretsSource => ({
  id: secret.id,
  name: secret.name,
  path: secret.path,
  isValueHidden: secret.value.status === "unreadable",
  isRotated: Boolean(secret.managedBy),
  isHoneyToken: Boolean(secret.honeyToken)
});

export const valueOfSource = (source: Secret, loadedValues: LoadedValues) => {
  const loaded =
    readableValue(source) ??
    loadedValues[
      valueKey(source.environment, source.path, source.name, false, source.version, source.id)
    ];
  return typeof loaded === "string" ? loaded : undefined;
};

export const copyLocally = ({
  current,
  project,
  environment,
  folderSteps,
  requestGroups,
  attributes,
  shouldOverwrite,
  loadedValues
}: {
  current: Resource[];
  project: string;
  environment: string;
  folderSteps: { parentPath: string; name: string }[];
  requestGroups: CopySecretsRequestGroup[];
  attributes: CopySecretsAttributes;
  shouldOverwrite: boolean;
  loadedValues: LoadedValues;
}) => {
  const next = [...current];
  const timestamp = new Date().toISOString();
  let changed = false;
  folderSteps.forEach(({ parentPath, name }) => {
    if (folderExists(next, project, environment, joinCopyPath(parentPath, name))) return;
    next.push({
      kind: "folder",
      project,
      environment,
      path: parentPath,
      name,
      description: "",
      id: `${project}:${environment}:${parentPath}:folder:${name}`,
      createdAt: timestamp,
      updatedAt: timestamp
    });
    changed = true;
  });

  const chunks = requestGroups.flatMap((group) =>
    chunkCopySecretIds(group.secretIds).map((secretIds) => ({ ...group, secretIds }))
  );
  const error = chunks.reduce<string | undefined>((failure, chunk) => {
    if (failure) return failure;
    const sources = chunk.secretIds.flatMap((id) => {
      const source = next.find((resource) => resource.id === id);
      return source?.kind === "secret" ? [source] : [];
    });
    const findExisting = (name: string) =>
      next.findIndex(
        (resource) =>
          resource.kind === "secret" &&
          resource.project === project &&
          resource.environment === environment &&
          resource.path === chunk.destinationPath &&
          resource.name === name
      );
    const blocked = sources.flatMap((source) => {
      const existing = next[findExisting(source.name)];
      if (existing?.kind !== "secret") return [];
      if (!shouldOverwrite)
        return [
          `Secret with key '${source.name}' already exists at destination. Set shouldOverwrite to true to replace it.`
        ];
      if (existing.managedBy)
        return [
          `Cannot duplicate to '${chunk.destinationPath}' because the destination key '${source.name}' is managed by a secret rotation.`
        ];
      if (existing.honeyToken)
        return [
          `Cannot duplicate to '${chunk.destinationPath}' because the destination key '${source.name}' is a honey token secret.`
        ];
      return [];
    })[0];
    if (blocked) return blocked;

    sources.forEach((source) => {
      const index = findExisting(source.name);
      const existing = next[index];
      const sourceValue = chunk.includeValues ? valueOfSource(source, loadedValues) : undefined;
      if (existing?.kind === "secret") {
        const patched: Secret = {
          ...existing,
          ...(attributes.comment && source.comment ? { comment: source.comment } : {}),
          ...(attributes.tags ? { tags: [...source.tags] } : {}),
          ...(attributes.metadata
            ? { metadata: source.metadata.map((entry) => ({ ...entry })) }
            : {}),
          ...(attributes.skipMultilineEncoding
            ? { skipMultilineEncoding: Boolean(source.skipMultilineEncoding) }
            : {}),
          updatedAt: timestamp
        };
        if (sourceValue === undefined) {
          next[index] = patched;
          return;
        }
        const version = existing.version + 1;
        next[index] = {
          ...patched,
          value: { status: "present", value: sourceValue },
          version
        };
        return;
      }
      next.push({
        kind: "secret",
        project,
        environment,
        path: chunk.destinationPath,
        name: source.name,
        id: `${project}:${environment}:${chunk.destinationPath}:secret:${source.name}`,
        createdAt: timestamp,
        updatedAt: timestamp,
        value: { status: "present", value: sourceValue ?? "" },
        comment: attributes.comment ? source.comment : "",
        tags: attributes.tags ? [...source.tags] : [],
        metadata: attributes.metadata ? source.metadata.map((entry) => ({ ...entry })) : [],
        version: 1,
        ...(attributes.skipMultilineEncoding && source.skipMultilineEncoding
          ? { skipMultilineEncoding: true }
          : {})
      });
    });
    changed = changed || sources.length > 0;
    return undefined;
  }, undefined);

  return { next, error, changed };
};
