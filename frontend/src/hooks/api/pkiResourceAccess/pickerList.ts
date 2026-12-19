export type PickerListState<T> =
  | { kind: "load-failed"; error: unknown }
  | { kind: "loading" }
  | { kind: "none-exist" }
  | { kind: "none-usable" }
  | { kind: "ok"; options: T[]; warning?: string };

export type PickerListKind = PickerListState<unknown>["kind"];

export type PickerListCopy = Record<PickerListKind, string>;

export type PickerListSource = { data?: unknown; error?: unknown };

export type PickerListExtras = {
  // Needed only to tell "none exist" from "none usable" once the usable list is empty.
  explainEmpty?: readonly PickerListSource[];
  // Add options when they load; a failure leaves the others usable and shows the warning.
  partial?: { sources: readonly PickerListSource[]; warning: string };
};

const failureOf = (sources: readonly PickerListSource[]) =>
  sources.find((source) => source.data === undefined && source.error);

const isPending = (sources: readonly PickerListSource[]) =>
  sources.some((source) => source.data === undefined && !source.error);

export const resolvePickerList = <T>(
  sources: readonly PickerListSource[],
  lists: () => { all: readonly unknown[]; usable: T[] },
  { explainEmpty = [], partial }: PickerListExtras = {}
): PickerListState<T> => {
  const failed = failureOf(sources);
  if (failed) return { kind: "load-failed", error: failed.error };
  if (isPending(sources) || isPending(partial?.sources ?? [])) return { kind: "loading" };
  const { all, usable } = lists();
  const partialFailed = failureOf(partial?.sources ?? []);
  if (usable.length > 0) {
    return partialFailed
      ? { kind: "ok", options: usable, warning: partial?.warning }
      : { kind: "ok", options: usable };
  }
  if (partialFailed) return { kind: "load-failed", error: partialFailed.error };
  const explainFailed = failureOf(explainEmpty);
  if (explainFailed) return { kind: "load-failed", error: explainFailed.error };
  if (isPending(explainEmpty)) return { kind: "loading" };
  if (all.length === 0) return { kind: "none-exist" };
  return { kind: "none-usable" };
};

export const pickerOptions = <T>(state: PickerListState<T>): T[] =>
  state.kind === "ok" ? state.options : [];

export const pickerWarning = (state: PickerListState<unknown>): string | undefined =>
  state.kind === "ok" ? state.warning : undefined;

export type MyRolesSource = {
  data?: { rolesByResourceId: Readonly<Record<string, string>> };
  error?: unknown;
};

export type ItemAccess = "usable" | "unusable" | "unknown" | "pending";

// A capped page of a list can't say an item is unusable; only the caller's own roles can.
export const itemAccess = (
  id: string,
  roles: MyRolesSource,
  offered: readonly { id: string }[] = []
): ItemAccess => {
  if (offered.some((entry) => entry.id === id)) return "usable";
  if (roles.data) return roles.data.rolesByResourceId[id] ? "usable" : "unusable";
  return roles.error ? "unknown" : "pending";
};

export type SelectionState = "ready" | "loading" | "failed";

// Whether the selected item's own record has loaded, so a pending or failed load never reads as "none selected".
export const selectionState = (
  id: string,
  shown: readonly { id: string }[],
  source: { data?: unknown; error?: unknown }
): SelectionState => {
  if (!id || shown.some((entry) => entry.id === id) || source.data !== undefined) return "ready";
  return source.error ? "failed" : "loading";
};
