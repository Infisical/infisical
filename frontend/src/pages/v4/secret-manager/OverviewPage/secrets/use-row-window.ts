import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { defaultRangeExtractor, type Range, useVirtualizer } from "@tanstack/react-virtual";

const ESTIMATED_ROW_HEIGHT = 40;
const OVERSCAN = 10;

export type RowWindowItem =
  | { type: "row"; index: number }
  | { type: "gap"; id: string; height: number; anchor: boolean };

const scrollParent = (node: HTMLElement | null) => {
  let current = node?.closest("table")?.parentElement?.parentElement ?? null;
  while (current) {
    const { overflowY } = getComputedStyle(current);
    if (overflowY === "auto" || overflowY === "scroll") return current;
    current = current.parentElement;
  }
  return null;
};

export const useRowWindow = ({ enabled, keys }: { enabled: boolean; keys: string[] }) => {
  const [anchor, setAnchor] = useState<HTMLTableRowElement | null>(null);
  const [margin, setMargin] = useState(0);
  const [focusedKey, setFocusedKey] = useState<string>();
  const signature = keys.join("\n");
  const keysRef = useRef(keys);
  keysRef.current = keys;
  const indexByKey = useMemo(
    () => new Map(keysRef.current.map((key, index) => [key, index])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [signature]
  );
  const focusedIndex = focusedKey === undefined ? undefined : indexByKey.get(focusedKey);
  const scroller = useMemo(() => scrollParent(anchor), [anchor]);

  const virtualizer = useVirtualizer({
    count: keys.length,
    enabled,
    getScrollElement: () => scroller,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    overscan: OVERSCAN,
    scrollMargin: margin,
    getItemKey: useCallback(
      (index: number) => keysRef.current[index] ?? index,
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [signature]
    ),
    rangeExtractor: useCallback(
      (range: Range) => {
        const indexes = defaultRangeExtractor(range);
        if (focusedIndex === undefined || indexes.includes(focusedIndex)) return indexes;
        return [...indexes, focusedIndex].sort((a, b) => a - b);
      },
      [focusedIndex]
    )
  });

  const measure = useCallback(() => {
    const body = anchor?.parentElement;
    if (!body || !scroller || !anchor) return;
    const nextMargin = Math.round(
      anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    );
    setMargin((current) => (Math.abs(current - nextMargin) < 1 ? current : nextMargin));
    let index: number | undefined;
    let size = 0;
    const flush = () => {
      if (index === undefined) return;
      const known = virtualizer.measurementsCache[index]?.size;
      if (known === undefined || Math.abs(known - size) >= 0.5) virtualizer.resizeItem(index, size);
      index = undefined;
    };
    Array.from(body.children).forEach((child) => {
      const row = child as HTMLElement;
      if (row.dataset.spacer !== undefined) {
        flush();
        return;
      }
      const key = row.dataset.rowKey;
      if (key !== undefined) {
        flush();
        index = indexByKey.get(key);
        size = 0;
        if (index !== undefined) row.setAttribute("aria-rowindex", String(index + 2));
      }
      if (index !== undefined) size += row.getBoundingClientRect().height;
    });
    flush();
  }, [anchor, scroller, virtualizer, indexByKey]);

  useLayoutEffect(() => {
    if (enabled) measure();
  });

  useLayoutEffect(() => {
    const body = anchor?.parentElement;
    if (!enabled || !body) return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    const onFocus = (event: FocusEvent) => {
      let row = (event.target as HTMLElement).closest<HTMLElement>("tbody > tr");
      while (row && row.parentElement !== body)
        row = row.parentElement?.closest<HTMLElement>("tbody > tr") ?? null;
      while (row && row.dataset.rowKey === undefined)
        row = row.previousElementSibling as HTMLElement | null;
      if (row?.dataset.rowKey !== undefined) setFocusedKey(row.dataset.rowKey);
    };
    body.addEventListener("focusin", onFocus);
    return () => {
      observer.disconnect();
      body.removeEventListener("focusin", onFocus);
    };
  }, [enabled, anchor, measure]);

  const scrollToKey = useCallback(
    (key: string) => {
      const index = indexByKey.get(key);
      if (index === undefined) return false;
      virtualizer.scrollToIndex(index, { align: "auto" });
      return true;
    },
    [indexByKey, virtualizer]
  );

  if (!enabled)
    return {
      items: keys.map((_, index): RowWindowItem => ({ type: "row", index })),
      rowCount: undefined,
      anchorRef: setAnchor,
      scrollToKey: undefined
    };

  const items: RowWindowItem[] = [];
  let cursor = margin;
  virtualizer.getVirtualItems().forEach((item, position) => {
    if (position === 0 || item.start - cursor >= 1)
      items.push({
        type: "gap",
        id: position === 0 ? "top" : `before-${item.index}`,
        height: Math.max(0, item.start - cursor),
        anchor: position === 0
      });
    items.push({ type: "row", index: item.index });
    cursor = item.end;
  });
  if (!items.length) items.push({ type: "gap", id: "top", height: 0, anchor: true });
  const rest = margin + virtualizer.getTotalSize() - cursor;
  if (items.length > 1 && rest >= 1)
    items.push({ type: "gap", id: "bottom", height: rest, anchor: false });
  return { items, rowCount: keys.length + 1, anchorRef: setAnchor, scrollToKey };
};
