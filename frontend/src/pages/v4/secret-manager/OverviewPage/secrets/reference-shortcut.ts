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

type ValueOf = (secret: Secret) => string | undefined;

function followReferences(
  value: string,
  from: Target,
  target: Target,
  resources: readonly Resource[],
  valueOf: ValueOf
) {
  const seen = new Set<string>();
  const unknown: Secret[] = [];
  const queue = [{ value, from }];
  for (let next = queue.shift(); next; next = queue.shift()) {
    for (const reference of sameProjectReferences(next.value)) {
      const to = resolveReference(reference, next.from);
      if (sameTarget(to, target)) return { loops: true, unknown };
      const id = `${to.environment}:${to.path}:${to.key}`;
      const secret = seen.has(id) ? undefined : secretAt(resources, to);
      seen.add(id);
      const secretValue = secret && valueOf(secret);
      if (secret && secretValue === undefined) unknown.push(secret);
      else if (secretValue !== undefined) queue.push({ value: secretValue, from: to });
    }
  }
  return { loops: false, unknown };
}

export const unresolvedReferences = (
  value: string,
  target: Target,
  resources: readonly Resource[],
  valueOf: ValueOf = readableValue
) => followReferences(value, target, target, resources, valueOf).unknown;

export function referenceProblem({
  value,
  target,
  resources,
  valueOf = readableValue
}: {
  value: string;
  target: Target;
  resources: readonly Resource[];
  valueOf?: ValueOf;
}): string | undefined {
  if (
    sameProjectReferences(value).some((reference) =>
      sameTarget(resolveReference(reference, target), target)
    )
  )
    return "A secret can't reference itself";
  return followReferences(value, target, target, resources, valueOf).loops
    ? "This reference loops back to this secret"
    : undefined;
}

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
      else if (secret.value.status === "failed")
        block = `Couldn't read ${secret.name} in ${label}: ${secret.value.message}`;
      else if (
        value !== undefined &&
        followReferences(value, { ...secret, key: secret.name }, target, entries, readableValue)
          .loops
      )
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
