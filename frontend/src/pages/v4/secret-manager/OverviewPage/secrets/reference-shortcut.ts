import { readableValue, type Resource, type Scope, type Secret } from "../secrets-model";
import { referencesIn, resolveReference } from "./secret-references";

type Target = Scope & { key: string };
type EnvironmentOption = { value: string; label: string };

export type ReferenceSourceOption = {
  secret: Secret;
  environment: string;
  label: string;
  reference: string;
  block?: string;
};

const SEGMENT = /^[a-zA-Z0-9-_]+$/;
const KEY = /^[a-zA-Z0-9-_]+(?: +[a-zA-Z0-9-_]+)*$/;

export const canReference = (path: string, key: string) =>
  KEY.test(key) &&
  path
    .split("/")
    .filter(Boolean)
    .every((folder) => SEGMENT.test(folder));

export const referenceTo = (environment: string, path: string, key: string) =>
  `\${${[environment, ...path.split("/").filter(Boolean), key].join(".")}}`;

const sameTarget = (a: Target, b: Target) =>
  a.project === b.project &&
  a.environment === b.environment &&
  a.path === b.path &&
  a.key === b.key;

const pointsAt = (value: string, from: Target, target: Target) =>
  referencesIn(value).some(
    (reference) =>
      !reference.startsWith("@") && sameTarget(resolveReference(reference, from), target)
  );

export function referenceSources({
  target,
  entries,
  environments
}: {
  target: Target;
  entries: readonly Secret[];
  environments: readonly EnvironmentOption[];
}): ReferenceSourceOption[] {
  if (!canReference(target.path, target.key)) return [];
  const order = environments.map((environment) => environment.value);
  const known = new Set(order);
  const at = order.indexOf(target.environment);
  const labelOf = (slug: string) =>
    environments.find((environment) => environment.value === slug)?.label ?? slug;
  const options = entries
    .filter(
      (secret) =>
        secret.environment !== target.environment &&
        secret.path === target.path &&
        secret.name === target.key &&
        known.has(secret.environment)
    )
    .map((secret) => {
      const label = labelOf(secret.environment);
      const value = readableValue(secret);
      let block: string | undefined;
      if (secret.honeyToken) block = "Honey tokens can't be referenced";
      else if (secret.value.status === "unreadable")
        block = `You can't read ${secret.name} in ${label}`;
      else if (secret.value.status === "loading") block = `Checking ${label}`;
      else if (value !== undefined && pointsAt(value, { ...secret, key: secret.name }, target))
        block = `${label} already references ${labelOf(target.environment)}`;
      return {
        secret,
        environment: secret.environment,
        label,
        reference: referenceTo(secret.environment, secret.path, secret.name),
        block
      };
    });
  const distance = (slug: string) => {
    const index = order.indexOf(slug);
    return index < at ? at - index : index + order.length;
  };
  return options.sort((a, b) => distance(a.environment) - distance(b.environment));
}

const secretAt = (resources: readonly Resource[], target: Target) =>
  resources.find(
    (resource): resource is Secret =>
      resource.kind === "secret" &&
      resource.project === target.project &&
      resource.environment === target.environment &&
      resource.path === target.path &&
      resource.name === target.key
  );

const sameProjectReferences = (value: string) =>
  referencesIn(value).filter((reference) => !reference.startsWith("@"));

export const referencedSecrets = (
  value: string,
  target: Target,
  resources: readonly Resource[]
): Secret[] =>
  sameProjectReferences(value).flatMap(
    (reference) => secretAt(resources, resolveReference(reference, target)) ?? []
  );

export function referenceProblem({
  value,
  target,
  resources,
  valueOf = readableValue
}: {
  value: string;
  target: Target;
  resources: readonly Resource[];
  valueOf?: (secret: Secret) => string | undefined;
}): string | undefined {
  const references = sameProjectReferences(value);
  if (references.some((reference) => sameTarget(resolveReference(reference, target), target)))
    return "A secret can't reference itself";
  const loops = references.some((reference) => {
    const to = resolveReference(reference, target);
    const source = secretAt(resources, to);
    const sourceValue = source && valueOf(source);
    return sourceValue !== undefined && pointsAt(sourceValue, to, target);
  });
  return loops ? "This reference loops back to this secret" : undefined;
}
