import type { KeyboardEvent, PointerEvent } from "react";
import { useRef } from "react";

import styles from "./overview.module.css";

const KEYBOARD_STEP = 16;
const DRAG_THRESHOLD = 3;
const ENVIRONMENT_MIN = 160;

type Props = {
  label: string;
  onResize: (width: number | undefined) => void;
};

type Target = { element: HTMLElement; property: string; flag: string };

const headOf = (handle: HTMLElement) => handle.closest("th");

const targetOf = (handle: HTMLElement): Target | undefined => {
  const head = headOf(handle);
  const table = handle.closest("table");
  if (!head || !table) return undefined;
  if (head.cellIndex === 1)
    return { element: table, property: "--secrets-name-user", flag: "data-name-resized" };
  const col = table.querySelectorAll(":scope > colgroup > col")[head.cellIndex];
  if (!(col instanceof HTMLElement)) return undefined;
  return { element: col, property: "--secrets-env-user", flag: "data-env-resized" };
};

const syncEnvironmentTotal = (handle: HTMLElement) => {
  const table = handle.closest("table");
  if (!table) return;
  const resized = Array.from(
    table.querySelectorAll<HTMLElement>(":scope > colgroup > col[data-env-resized]")
  );
  const total = resized.reduce(
    (sum, col) => sum + (parseFloat(col.style.getPropertyValue("--secrets-env-user")) || 0),
    0
  );
  table.style.setProperty("--secrets-env-fixed", `${total}px`);
  table.style.setProperty("--secrets-env-resized", String(resized.length));
};

const write = (handle: HTMLElement, value: string | null) => {
  const target = targetOf(handle);
  if (!target) return;
  if (value === null) {
    target.element.style.removeProperty(target.property);
    target.element.removeAttribute(target.flag);
  } else {
    target.element.style.setProperty(target.property, value);
    target.element.setAttribute(target.flag, "");
  }
  syncEnvironmentTotal(handle);
};

const preview = (handle: HTMLElement, width: number) => {
  const floor = headOf(handle)?.cellIndex === 1 ? 0 : ENVIRONMENT_MIN;
  write(handle, `${Math.round(Math.max(floor, width))}px`);
  const rendered = Math.round(headOf(handle)?.getBoundingClientRect().width ?? width);
  write(handle, `${rendered}px`);
  return rendered;
};

const direction = (handle: HTMLElement) => (getComputedStyle(handle).direction === "rtl" ? -1 : 1);

export const ColumnResize = ({ label, onResize }: Props) => {
  const drag = useRef<{ startX: number; startWidth: number; restore: string | null } | null>(null);

  const reset = (handle: HTMLElement) => {
    write(handle, null);
    onResize(undefined);
  };

  return (
    <button
      type="button"
      className={styles.columnResize}
      aria-label={`Resize ${label} column`}
      title="Drag or use arrow keys to resize. Double-click to reset."
      onPointerDown={(event: PointerEvent<HTMLButtonElement>) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const head = headOf(event.currentTarget);
        const target = targetOf(event.currentTarget);
        if (!head || !target) return;
        drag.current = {
          startX: event.clientX,
          startWidth: head.getBoundingClientRect().width,
          restore: target.element.hasAttribute(target.flag)
            ? target.element.style.getPropertyValue(target.property)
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
        const { startX, startWidth, restore } = drag.current;
        drag.current = null;
        if (Math.abs(event.clientX - startX) < DRAG_THRESHOLD) {
          write(event.currentTarget, restore);
          return;
        }
        onResize(
          preview(
            event.currentTarget,
            startWidth + direction(event.currentTarget) * (event.clientX - startX)
          )
        );
      }}
      onPointerCancel={(event) => {
        if (drag.current) write(event.currentTarget, drag.current.restore);
        drag.current = null;
      }}
      onDoubleClick={(event) => reset(event.currentTarget)}
      onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.key === "Home") {
          event.preventDefault();
          reset(event.currentTarget);
          return;
        }
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const head = headOf(event.currentTarget);
        if (!head) return;
        const step = event.key === "ArrowRight" ? KEYBOARD_STEP : -KEYBOARD_STEP;
        onResize(
          preview(
            event.currentTarget,
            head.getBoundingClientRect().width + direction(event.currentTarget) * step
          )
        );
      }}
    />
  );
};
