import { useState } from "react";

export const COLLAPSED_ROW_COUNT = 4;

export const useCollapsedRows = <Row>(
  all: Row[],
  {
    hasMore = false,
    disabled = false,
    isKept
  }: {
    hasMore?: boolean;
    disabled?: boolean;
    isKept?: (row: Row) => boolean;
  } = {}
) => {
  const [showAll, setShowAll] = useState(false);
  const [keptIndexes, setKeptIndexes] = useState<readonly number[]>([]);

  const isShown = (index: number) =>
    showAll || disabled || index < COLLAPSED_ROW_COUNT || keptIndexes.includes(index);
  const rows = all.filter((_, index) => isShown(index));
  const paged = !disabled && (hasMore || all.length > COLLAPSED_ROW_COUNT);

  return {
    rows,
    total: all.length,
    paged,
    canShowMore: paged && (hasMore || rows.length < all.length),
    canShowFewer:
      paged &&
      all.some((row, index) => index >= COLLAPSED_ROW_COUNT && isShown(index) && !isKept?.(row)),
    showMore: () => setShowAll(true),
    showFewer: () => {
      setKeptIndexes(all.flatMap((row, index) => (isKept?.(row) ? [index] : [])));
      setShowAll(false);
    }
  };
};
