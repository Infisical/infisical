import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger
} from "@infisical/cipher/ui/popover";
import { Select } from "@infisical/cipher/ui/select";
import { Text } from "@infisical/cipher/ui/text";
import { ArrowUpDownIcon } from "lucide-react";

import type { ColumnInfo } from "./protocol";
import type { SortCondition } from "./sql";

const DIRECTIONS = [
  { value: "ASC", label: "Ascending" },
  { value: "DESC", label: "Descending" }
];

type DraftSort = SortCondition & { id: string };

const toDraft = (sorts: SortCondition[]): DraftSort[] =>
  sorts.map((sort) => ({ ...sort, id: crypto.randomUUID() }));

export const SortPopover = ({
  columns,
  sorts,
  onSortsChange
}: {
  columns: ColumnInfo[];
  sorts: SortCondition[];
  onSortsChange: (sorts: SortCondition[]) => Promise<boolean>;
}) => {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<DraftSort[]>(() => toDraft(sorts));
  const [isApplying, setIsApplying] = useState(false);
  const unused = columns.filter(({ name }) => !draft.some((sort) => sort.column === name));

  const update = (index: number, patch: Partial<SortCondition>) =>
    setDraft((previous) =>
      previous.map((sort, position) => (position === index ? { ...sort, ...patch } : sort))
    );

  const apply = async (next: DraftSort[]) => {
    setIsApplying(true);
    const ok = await onSortsChange(next.map(({ id, ...sort }) => sort));
    setIsApplying(false);
    if (ok) setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next && isApplying) return;
        if (next) setDraft(toDraft(sorts));
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" icon={ArrowUpDownIcon}>
          {sorts.length > 0 ? `${sorts.length} ${sorts.length === 1 ? "sort" : "sorts"}` : "Sort"}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" style={{ width: 440 }}>
        <PopoverHeader>
          <PopoverTitle>Sort</PopoverTitle>
        </PopoverHeader>
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--cipher-space-8)" }}>
          {draft.length === 0 ? (
            <Text muted>Sorted by primary key</Text>
          ) : (
            draft.map((sort, index) => (
              <div
                key={sort.id}
                style={{ display: "flex", alignItems: "center", gap: "var(--cipher-space-6)" }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <Combobox
                    label={`Sort ${index + 1} column`}
                    value={sort.column}
                    onChange={(column) => update(index, { column })}
                    options={columns
                      .filter(
                        ({ name }) =>
                          name === sort.column || !draft.some((other) => other.column === name)
                      )
                      .map(({ name }) => ({ value: name, label: name }))}
                  />
                </div>
                <div style={{ width: 150, flexShrink: 0 }}>
                  <Select
                    aria-label={`Sort ${index + 1} direction`}
                    size="sm"
                    value={sort.direction}
                    onChange={(direction) =>
                      update(index, { direction: direction as SortCondition["direction"] })
                    }
                    options={DIRECTIONS}
                  />
                </div>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  iconOnly
                  icon="x"
                  aria-label={`Remove sort on ${sort.column}`}
                  onClick={() =>
                    setDraft((previous) => previous.filter((_, position) => position !== index))
                  }
                />
              </div>
            ))
          )}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              gap: "var(--cipher-space-8)"
            }}
          >
            <Button
              variant="outline"
              size="sm"
              icon="plus"
              disabledReason={unused.length === 0 ? "Every column is already sorted" : undefined}
              onClick={() =>
                setDraft((previous) => [
                  ...previous,
                  { id: crypto.randomUUID(), column: unused[0]?.name ?? "", direction: "ASC" }
                ])
              }
            >
              Add sort
            </Button>
            <div style={{ display: "flex", gap: "var(--cipher-space-8)" }}>
              {sorts.length > 0 && (
                <Button variant="ghost" size="sm" onClick={() => apply([])}>
                  Clear all
                </Button>
              )}
              <Button size="sm" loading={isApplying} onClick={() => apply(draft)}>
                Apply
              </Button>
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
};
