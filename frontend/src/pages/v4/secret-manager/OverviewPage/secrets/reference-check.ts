import { useValueLoader } from "../bridge/values";
import { type LoadedValues, valueKey } from "../bridge/view-model";
import { readableValue, type Scope, type Secret } from "../secrets-model";
import { referenceProblem, unresolvedReferences } from "./reference-shortcut";
import { useReferenceSource } from "./secret-references";

const MAX_REFERENCE_HOPS = 10;

const keyOf = (secret: Secret) =>
  valueKey(secret.environment, secret.path, secret.name, false, secret.version, secret.id);

export function useReferenceCheck() {
  const loader = useValueLoader();
  const referenceSource = useReferenceSource();
  return async (value: string, target: Scope & { key: string }) => {
    const resources = referenceSource?.resources ?? [];
    const valueIn = (current: LoadedValues) => (secret: Secret) => {
      const fetched = current[keyOf(secret)];
      return readableValue(secret) ?? (typeof fetched === "string" ? fetched : undefined);
    };
    const missing = (current: LoadedValues) =>
      unresolvedReferences(value, target, resources, valueIn(current)).filter(
        (secret) => secret.value.status === "loading" && !(keyOf(secret) in current)
      );
    const loadChain = async (current: LoadedValues, hop: number): Promise<LoadedValues> => {
      const pending = missing(current);
      if (!pending.length || hop >= MAX_REFERENCE_HOPS) return current;
      return loadChain(await loader.ensure(pending), hop + 1);
    };
    const loaded = await loadChain({}, 0);
    return referenceProblem({ value, target, resources, valueOf: valueIn(loaded) });
  };
}
