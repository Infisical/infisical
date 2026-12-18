import type { KeyboardEvent, PointerEvent } from "react";
import { useRef } from "react";

import styles from "./overview.module.css";

const KEYBOARD_STEP = 16;

type Props = {
  onResize: (width: number | undefined) => void;
};

const headOf = (element: HTMLElement) => element.closest("th");
const tableOf = (element: HTMLElement) => element.closest("table");

const direction = (handle: HTMLElement) => (getComputedStyle(handle).direction === "rtl" ? -1 : 1);

const preview = (handle: HTMLElement, width: number) => {
  const table = tableOf(handle);
  if (!table) return undefined;
  table.style.setProperty("--secrets-name-user", `${Math.round(width)}px`);
  table.setAttribute("data-name-resized", "");
  const rendered = Math.round(headOf(handle)?.getBoundingClientRect().width ?? width);
  table.style.setProperty("--secrets-name-user", `${rendered}px`);
  return rendered;
};

export const NameColumnResize = ({ onResize }: Props) => {
  const drag = useRef<{ startX: number; startWidth: number; restore: string | null } | null>(null);

  const restore = (handle: HTMLElement) => {
    const table = tableOf(handle);
    if (!table || !drag.current) return;
    if (drag.current.restore === null) {
      table.style.removeProperty("--secrets-name-user");
      table.removeAttribute("data-name-resized");
    } else table.style.setProperty("--secrets-name-user", drag.current.restore);
  };

  return (
    <button
      type="button"
      className={styles.nameResize}
      aria-label="Resize Name column"
      title="Drag or use arrow keys to resize. Double-click to reset."
      onPointerDown={(event: PointerEvent<HTMLButtonElement>) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const head = headOf(event.currentTarget);
        const table = tableOf(event.currentTarget);
        if (!head || !table) return;
        drag.current = {
          startX: event.clientX,
          startWidth: head.getBoundingClientRect().width,
          restore: table.hasAttribute("data-name-resized")
            ? table.style.getPropertyValue("--secrets-name-user")
            : null
        };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!drag.current) return;
        preview(
          event.currentTarget,
          drag.current.startWidth +
            direction(event.currentTarget) * (event.clientX - drag.current.startX)
        );
      }}
      onPointerUp={(event) => {
        if (!drag.current) return;
        const moved = Math.abs(event.clientX - drag.current.startX) >= 3;
        const width = moved
          ? preview(
              event.currentTarget,
              drag.current.startWidth +
                direction(event.currentTarget) * (event.clientX - drag.current.startX)
            )
          : undefined;
        if (width) onResize(width);
        else restore(event.currentTarget);
        drag.current = null;
      }}
      onPointerCancel={(event) => {
        restore(event.currentTarget);
        drag.current = null;
      }}
      onDoubleClick={(event) => {
        const table = tableOf(event.currentTarget);
        table?.style.removeProperty("--secrets-name-user");
        table?.removeAttribute("data-name-resized");
        onResize(undefined);
      }}
      onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.key === "Home") {
          event.preventDefault();
          const table = tableOf(event.currentTarget);
          table?.style.removeProperty("--secrets-name-user");
          table?.removeAttribute("data-name-resized");
          onResize(undefined);
          return;
        }
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const head = headOf(event.currentTarget);
        if (!head) return;
        const width = preview(
          event.currentTarget,
          head.getBoundingClientRect().width +
            (event.key === "ArrowRight" ? KEYBOARD_STEP : -KEYBOARD_STEP)
        );
        if (width) onResize(width);
      }}
    />
  );
};
