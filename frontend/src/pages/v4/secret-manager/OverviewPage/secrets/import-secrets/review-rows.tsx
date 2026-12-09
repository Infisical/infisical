import { type ReactNode, type Ref, useCallback, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

import styles from "./import-secrets.module.css";

// Up to this many rows render in full, so find-in-page reaches all of them.
const WINDOW_THRESHOLD = 100;
const ESTIMATED_ROW_HEIGHT = 40;

export type ReviewRowProps = {
  ref?: Ref<HTMLTableRowElement>;
  "data-index"?: number;
  "aria-rowindex"?: number;
};

// Renders only the rows near the visible part of the review table's scroll area. It owns the
// scroll subscription, so scrolling re-renders these rows and never the sheet around them. Row
// state (revealed values, edited keys, collapsed folders) lives in the sheet, so a row that
// scrolls out and back shows it again.
export function ReviewRows<Row extends { id: string }>({
  rows,
  renderRow
}: {
  rows: Row[];
  renderRow: (row: Row, props: ReviewRowProps) => ReactNode;
}) {
  const windowed = rows.length > WINDOW_THRESHOLD;
  const [anchor, setAnchor] = useState<HTMLTableRowElement | null>(null);
  const viewport = anchor?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null;
  const virtualizer = useVirtualizer({
    count: rows.length,
    enabled: windowed,
    getScrollElement: () => viewport,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    overscan: 10,
    // The sticky header sits above the first row inside the scroll area.
    scrollMargin: anchor?.offsetTop ?? 0,
    getItemKey: useCallback((index: number) => rows[index]?.id ?? index, [rows])
  });
  if (!windowed) return rows.map((row) => renderRow(row, {}));

  const items = virtualizer.getVirtualItems();
  const margin = virtualizer.options.scrollMargin;
  const before = items.length ? items[0].start - margin : 0;
  const after = items.length ? virtualizer.getTotalSize() - items[items.length - 1].end : 0;
  return (
    <>
      <tr ref={setAnchor} aria-hidden className={styles.rowGap}>
        <td colSpan={3} height={before} />
      </tr>
      {items.map((item) =>
        renderRow(rows[item.index], {
          ref: virtualizer.measureElement,
          "data-index": item.index,
          // The header is row 1.
          "aria-rowindex": item.index + 2
        })
      )}
      <tr aria-hidden className={styles.rowGap}>
        <td colSpan={3} height={after} />
      </tr>
    </>
  );
}
