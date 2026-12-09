import { type ReactNode, type RefObject, useImperativeHandle } from "react";

import { useRowWindow } from "@app/hooks/useRowWindow";

import styles from "./overview.module.css";

export type WindowedRowsHandle = { scrollToKey: (key: string) => boolean };

// Renders only the rows near the viewport when enabled. It owns the scroll subscription, so a
// window shift re-renders this component and the rows entering or leaving, never the page that
// holds every row's data.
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
  useImperativeHandle(handle, () => ({ scrollToKey }), [scrollToKey]);
  return items.map((item) =>
    item.type === "gap" ? (
      <tr
        key={item.id}
        ref={item.anchor ? anchorRef : undefined}
        data-spacer=""
        aria-hidden
        className={styles.rowGap}
      >
        <td height={item.height} />
      </tr>
    ) : (
      renderRow(item.index)
    )
  );
}
