import { type ReactNode, type RefObject, useImperativeHandle } from "react";

import { useRowWindow } from "./use-row-window";

import styles from "./overview.module.css";

export type WindowedRowsHandle = { scrollToKey: (key: string) => boolean };

// Owns the scroll subscription, so a window shift re-renders this component and the rows entering
// or leaving, never the page that holds every row's data.
export function WindowedRows({
  enabled,
  keys,
  renderRow,
  handle
}: {
  enabled: boolean;
  keys: string[];
  renderRow: (index: number) => ReactNode;
  handle: RefObject<WindowedRowsHandle | null>;
}) {
  const { items, anchorRef, scrollToKey } = useRowWindow({ enabled, keys });
  useImperativeHandle(handle, () => ({ scrollToKey: (key) => scrollToKey?.(key) ?? false }), [
    scrollToKey
  ]);
  return items.map((item) =>
    item.type === "gap" ? (
      <tr
        key={item.id}
        ref={item.anchor ? anchorRef : undefined}
        data-spacer=""
        aria-hidden
        className={styles.rowGap}
        style={{ height: item.height }}
      />
    ) : (
      renderRow(item.index)
    )
  );
}
