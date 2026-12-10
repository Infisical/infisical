import { Children, Fragment, isValidElement, type ReactNode } from "react";

import { ROW_WINDOW_THRESHOLD, useRowWindow } from "@app/hooks/useRowWindow";

// Renders only the rows near the viewport once the page holds more than ROW_WINDOW_THRESHOLD of
// them. Each child is one resource row, which may render several table rows, so a hidden marker
// row ahead of it tells the window where the item starts.
export const WindowedTableRows = ({
  children,
  heldCount = 0
}: {
  children: ReactNode;
  /** The first rows stay mounted: a quick-added row can open with an editor nobody pressed. */
  heldCount?: number;
}) => {
  const rows = Children.toArray(children).filter(isValidElement);
  const keys = rows.map((row) => String(row.key));
  const enabled = rows.length > ROW_WINDOW_THRESHOLD;
  const { items, anchorRef } = useRowWindow({
    enabled,
    keys,
    heldKeys: keys.slice(0, heldCount)
  });
  if (!enabled) return children;
  return items.map((item) =>
    item.type === "gap" ? (
      <tr
        key={item.id}
        ref={item.anchor ? anchorRef : undefined}
        data-spacer=""
        aria-hidden
        className="border-0"
      >
        <td height={item.height} className="border-0 p-0" />
      </tr>
    ) : (
      <Fragment key={keys[item.index]}>
        <tr hidden data-row-key={keys[item.index]} />
        {rows[item.index]}
      </Fragment>
    )
  );
};
