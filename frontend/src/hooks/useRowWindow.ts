import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { defaultRangeExtractor, type Range, useVirtualizer } from "@tanstack/react-virtual";

// A page of up to this many rows renders every row, so find-in-page reaches all of them. Larger
// pages render only the rows near the viewport.
export const ROW_WINDOW_THRESHOLD = 100;
const ESTIMATED_ROW_HEIGHT = 40;
const OVERSCAN = 10;

export type RowWindowItem =
  | { type: "row"; index: number }
  | { type: "gap"; id: string; height: number; anchor: boolean };

const scrollParent = (node: HTMLElement | null) => {
  // The table's own container scrolls sideways only, so the search starts above it.
  let current = node?.closest("table")?.parentElement?.parentElement ?? null;
  while (current) {
    const { overflowY } = getComputedStyle(current);
    if (overflowY === "auto" || overflowY === "scroll") return current;
    current = current.parentElement;
  }
  return null;
};

const rowKeyOf = (target: EventTarget | null, body: HTMLElement) => {
  let row = target instanceof Element ? target.closest<HTMLElement>("tr") : null;
  while (row && row.parentElement !== body) row = row.parentElement?.closest("tr") ?? null;
  while (row && row.dataset.rowKey === undefined)
    row = row.previousElementSibling as HTMLElement | null;
  return row?.dataset.rowKey;
};

// Windows the rows of a table body that scrolls with the page. Each item starts at a row carrying
// data-row-key (its key in `keys`) and includes the rows after it, up to the next keyed row or
// spacer. Render `items` in order: a gap is a spacer row with data-spacer, and the gap flagged
// `anchor` takes `anchorRef`.
export const useRowWindow = ({
  enabled,
  keys,
  heldKeys
}: {
  enabled: boolean;
  keys: string[];
  /** Rows to keep mounted that the user may never press or focus, such as one opened with an editor already showing. */
  heldKeys?: string[];
}) => {
  const [anchor, setAnchor] = useState<HTMLTableRowElement | null>(null);
  const [margin, setMargin] = useState(0);
  const [printing, setPrinting] = useState(false);
  // A row holds state of its own (a revealed value, an open editor, an open menu), and all of it
  // starts with a press or a focus inside the row. Rows touched that way stay mounted.
  const [touched, setTouched] = useState<string[]>([]);
  const windowed = enabled && !printing;
  const signature = keys.join("\n");
  const heldSignature = (heldKeys ?? []).join("\n");
  const keysRef = useRef(keys);
  useLayoutEffect(() => {
    keysRef.current = keys;
  });
  const indexByKey = useMemo(
    () => new Map(signature ? signature.split("\n").map((key, index) => [key, index]) : []),
    [signature]
  );
  // Rows touched while the page was short enough to render in full. They stay mounted when a
  // later row pushes the page over the threshold.
  const earlier = useRef(new Set<string>());
  const held = useMemo(
    () =>
      windowed
        ? [...new Set([...earlier.current, ...touched, ...heldSignature.split("\n")])]
            .flatMap((key) => indexByKey.get(key) ?? [])
            .sort((first, second) => first - second)
        : [],
    [windowed, touched, heldSignature, indexByKey]
  );
  useEffect(() => {
    if (windowed || !indexByKey.size) return undefined;
    const touch = (event: Event) => {
      let row = event.target instanceof Element ? event.target.closest<HTMLElement>("tr") : null;
      while (row) {
        const key = rowKeyOf(row, row.parentElement as HTMLElement);
        if (key !== undefined && indexByKey.has(key)) earlier.current.add(key);
        row = row.parentElement?.closest<HTMLElement>("tr") ?? null;
      }
    };
    document.addEventListener("focusin", touch);
    document.addEventListener("pointerdown", touch, true);
    return () => {
      document.removeEventListener("focusin", touch);
      document.removeEventListener("pointerdown", touch, true);
    };
  }, [windowed, indexByKey]);
  const scroller = useMemo(() => scrollParent(anchor), [anchor]);

  const virtualizer = useVirtualizer({
    count: keys.length,
    enabled: windowed,
    getScrollElement: () => scroller,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    overscan: OVERSCAN,
    scrollMargin: margin,
    getItemKey: useCallback(
      (index: number) => keysRef.current[index] ?? index,
      // Sizes are cached by key, so this must change identity when the keys do.
      [signature]
    ),
    rangeExtractor: useCallback(
      (range: Range) => {
        const indexes = defaultRangeExtractor(range);
        if (!held.length) return indexes;
        return [...new Set([...indexes, ...held])].sort((first, second) => first - second);
      },
      [held]
    )
  });

  const measure = useCallback(() => {
    const body = anchor?.parentElement;
    if (!body || !scroller || !anchor) return;
    const nextMargin = Math.round(
      anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    );
    setMargin((current) => (current === nextMargin ? current : nextMargin));
    // An item is its keyed row plus the rows that follow it (an expanded row's nested table).
    let index: number | undefined;
    let size = 0;
    let rowIndex: string | null = null;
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
        rowIndex = row.getAttribute("aria-rowindex");
      } else if (rowIndex && row.getAttribute("aria-rowindex") !== rowIndex) {
        // The rows after an item's first belong to it, so they share its position.
        row.setAttribute("aria-rowindex", rowIndex);
      }
      if (index !== undefined) size += row.getBoundingClientRect().height;
    });
    flush();
  }, [anchor, scroller, virtualizer, indexByKey]);

  useLayoutEffect(() => {
    if (windowed) measure();
  });

  useLayoutEffect(() => {
    const body = anchor?.parentElement;
    if (!windowed || !body) return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    const touch = (event: Event) => {
      const key = rowKeyOf(event.target, body);
      if (key !== undefined)
        setTouched((current) => (current.includes(key) ? current : [...current, key]));
    };
    body.addEventListener("focusin", touch);
    body.addEventListener("pointerdown", touch, true);
    return () => {
      observer.disconnect();
      body.removeEventListener("focusin", touch);
      body.removeEventListener("pointerdown", touch, true);
    };
  }, [windowed, anchor, measure]);

  useEffect(() => {
    if (!enabled) return undefined;
    // The browser lays the page out for print as soon as this returns.
    const before = () => flushSync(() => setPrinting(true));
    const after = () => setPrinting(false);
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
    };
  }, [enabled]);

  const scrollToKey = useCallback(
    (key: string) => {
      const index = indexByKey.get(key);
      if (!windowed || index === undefined) return false;
      virtualizer.scrollToIndex(index, { align: "auto" });
      return true;
    },
    [windowed, indexByKey, virtualizer]
  );

  if (!windowed)
    return {
      items: keys.map((_, index): RowWindowItem => ({ type: "row", index })),
      anchorRef: setAnchor,
      scrollToKey
    };

  const items: RowWindowItem[] = [];
  let cursor = margin;
  const ranged = virtualizer.getVirtualItems();
  // Before the scroller is known there is no range yet. Held rows stay mounted through that
  // render, or the state they hold would be lost as windowing begins.
  const virtual = ranged.length
    ? ranged
    : held.map((index) => {
        const start = margin + index * ESTIMATED_ROW_HEIGHT;
        return { index, start, end: start + ESTIMATED_ROW_HEIGHT };
      });
  virtual.forEach((item, position) => {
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
  return { items, anchorRef: setAnchor, scrollToKey };
};
