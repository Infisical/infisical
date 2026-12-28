export const availableFirst = <
  T extends { disabled?: boolean; disabledReason?: string; group?: string }
>(
  options: readonly T[]
): T[] => {
  const partitioned = [
    ...options.filter((option) => !option.disabled && !option.disabledReason),
    ...options.filter((option) => option.disabled || option.disabledReason)
  ];
  const groups = [...new Set(partitioned.map((option) => option.group ?? ""))];
  return partitioned.sort((a, b) => groups.indexOf(a.group ?? "") - groups.indexOf(b.group ?? ""));
};
