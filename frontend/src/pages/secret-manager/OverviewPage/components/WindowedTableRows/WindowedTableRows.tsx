import { Children, Fragment, isValidElement, type ReactNode } from "react";

import { ROW_WINDOW_THRESHOLD, useRowWindow } from "@app/hooks/useRowWindow";

// Renders only the rows near the viewport once the page holds more than ROW_WINDOW_THRESHOLD of
// them. Each child is one resource row, which may render several table rows, so a hidden marker
// row ahead of it tells the window where the item starts. The marker is there below the threshold
// too, so presses and focus are attributed to their row before windowing starts.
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
  const item = (index: number) => (
    // The same wrapper in both modes, so a row keeps its state when the page crosses the threshold.
    <Fragment key={keys[index]}>
      <tr key="marker" hidden data-row-key={keys[index]} />
      {rows[index]}
    </Fragment>
  );
  return items.map((entry) =>
    entry.type === "gap" ? (
      <tr
        key={`gap:${entry.id}`}
        ref={entry.anchor ? anchorRef : undefined}
        data-spacer=""
        aria-hidden
        className="border-0"
      >
        <td height={entry.height} className="border-0 p-0" />
      </tr>
    ) : (
      item(entry.index)
    )
  );
};
