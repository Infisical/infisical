import { useEffect } from "react";

/** Moves to the last page left when rows disappear. `total` is undefined until a page loads, which keeps the page as is. */
export const useClampedPage = ({
  page,
  setPage,
  pageSize,
  total
}: {
  page: number;
  setPage: (page: number) => void;
  pageSize: number;
  total: number | undefined;
}) => {
  useEffect(() => {
    if (total === undefined) return;
    const lastPage = Math.max(1, Math.ceil(total / pageSize));
    if (page > lastPage) setPage(lastPage);
  }, [page, setPage, pageSize, total]);
};
