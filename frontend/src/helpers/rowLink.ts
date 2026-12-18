import type { MouseEvent } from "react";

const ownControl =
  "a, button, input, select, textarea, label, [role=button], [role=checkbox], [role=combobox], [role=menuitem], [data-row-interactive]";

export const followRowLink = (event: MouseEvent<HTMLElement>) => {
  if (event.button > 1) return;
  const target = event.target instanceof Element ? event.target : null;
  if (!target || target.closest(ownControl)) return;
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode))
    return;
  event.currentTarget
    .querySelector("a[data-row-link]")
    ?.dispatchEvent(new globalThis.MouseEvent("click", event.nativeEvent));
};
