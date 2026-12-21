import { type RefObject, useEffect, useState } from "react";

export type EnvironmentScrollProps = {
  tableRef: RefObject<HTMLDivElement | null>;
  count: number;
};

export function useEnvironmentScroll({ tableRef, count }: EnvironmentScrollProps) {
  const [page, setPage] = useState<{
    position: string;
    previous?: number;
    next?: number;
  }>();

  useEffect(() => {
    const viewport = tableRef.current;
    const headers = viewport?.querySelector<HTMLTableElement>("table")?.tHead?.rows[0].cells;
    if (!viewport || !headers || count < 2) return undefined;

    let edges: number[] = [];
    const update = () => {
      const overflow = viewport.scrollWidth - viewport.clientWidth;
      if (!edges.length || overflow <= 1) {
        setPage(undefined);
        return;
      }
      const width = edges[count] - overflow;
      const left = Math.min(overflow, Math.max(0, viewport.scrollLeft));
      const right = left + width;
      const start = edges.findIndex((edge) => edge >= left - 1);
      const after = edges.findIndex((edge) => edge > right + 1);
      const nearestEdge = (offset: number) =>
        edges.reduce(
          (best, edge, i) => (Math.abs(edge - offset) < Math.abs(edges[best] - offset) ? i : best),
          0
        );
      const first = Math.min(count - 1, nearestEdge(left));
      const last = Math.max(first, nearestEdge(right) - 1);
      const range = first === last ? `${first + 1}` : `${first + 1}–${last + 1}`;
      const previous = edges[start - 1];
      const next = after === -1 ? undefined : edges[after] - width;
      const position = `${range} of ${count}`;
      setPage((current) =>
        current?.position === position && current.previous === previous && current.next === next
          ? current
          : { position, previous, next }
      );
    };
    const measure = () => {
      edges = [0];
      for (let i = 0; i < count; i += 1) {
        edges.push(edges[i] + headers[i + 2].getBoundingClientRect().width);
      }
      update();
    };
    let frame: number;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    observer.observe(viewport);
    Array.from(headers).forEach((header) => observer.observe(header));
    viewport.addEventListener("scroll", update);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [tableRef, count]);

  if (!page) return null;
  const moveTo = (left?: number) =>
    left === undefined ? undefined : () => tableRef.current?.scrollTo({ left });
  return { position: page.position, previous: moveTo(page.previous), next: moveTo(page.next) };
}
