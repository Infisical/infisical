import { useEffect } from "react";

const fullValueIn = (cell: HTMLTableCellElement, link: HTMLAnchorElement) => {
  const middle = Array.from(cell.querySelectorAll<HTMLElement>("[data-slot=middle-truncate]")).find(
    (element) => element.lastElementChild?.textContent !== element.firstElementChild?.textContent
  );
  if (middle) return middle.firstElementChild?.textContent ?? "";
  const clipped = [cell, ...cell.querySelectorAll<HTMLElement>("*")].find(
    (element) =>
      element.scrollWidth > element.clientWidth &&
      getComputedStyle(element).textOverflow === "ellipsis"
  );
  if (!clipped) return "";
  const titled = (link.contains(clipped) ? link.parentElement : clipped)?.closest("[title]");
  return titled?.getAttribute("title") ?? clipped.textContent ?? "";
};

// A RowLink's stretched overlay covers every cell, so the browser only ever sees the link and the
// primary cell's title above it. This names the hovered cell's full value on the link instead,
// and only when that value is truncated, until Cipher's DataTable does this itself.
export const useRowCellTitles = () => {
  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      const link = event.target;
      if (!(link instanceof HTMLAnchorElement) || !link.hasAttribute("data-row-link")) return;
      const row = link.closest<HTMLTableRowElement>("tr[data-stretched-link]");
      if (!row) return;
      const cell = Array.from(row.cells).find((candidate) => {
        const { left, right } = candidate.getBoundingClientRect();
        return event.clientX >= left && event.clientX < right;
      });
      const title = cell ? fullValueIn(cell, link) : "";
      if (link.getAttribute("title") !== title) link.setAttribute("title", title);
    };
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    return () => document.removeEventListener("pointermove", onPointerMove);
  }, []);
};
