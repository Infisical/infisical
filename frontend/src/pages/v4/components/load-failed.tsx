import type { ComponentProps, ReactNode } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { isAxiosError } from "axios";

import { errorMessage } from "../access/toast";
import type { V4RefetchableQuery } from "../data/contract";

type RetryableQuery = Pick<V4RefetchableQuery<unknown>, "error" | "isFetching" | "refetch">;

// Only these mean the record is gone or hidden from the viewer; anything else is a failed load worth retrying.
export const isMissingResource = (error: unknown) =>
  isAxiosError(error) && (error.response?.status === 404 || error.response?.status === 403);

export const LoadFailed = ({
  title,
  query,
  ...props
}: Omit<ComponentProps<typeof EmptyState>, "icon" | "title" | "description" | "actions"> & {
  title: string;
  query: RetryableQuery;
}) => (
  <EmptyState
    {...props}
    icon="alert-c"
    title={title}
    description={errorMessage(query.error)}
    actions={
      <Button variant="outline" loading={query.isFetching} onClick={() => query.refetch()}>
        Try again
      </Button>
    }
  />
);

/**
 * The loading and empty props for a list or table fed by one query, so a failed load shows its error and a retry
 * instead of the list's "nothing here" state.
 */
export const listState = (
  query: RetryableQuery & { isPending: boolean },
  {
    failedTitle,
    empty,
    media
  }: { failedTitle: string; empty: ReactNode; media?: ComponentProps<typeof EmptyState>["media"] }
) => ({
  loading: query.isPending && !query.error,
  empty: query.error ? (
    <LoadFailed ghost={false} size="sm" media={media} title={failedTitle} query={query} />
  ) : (
    empty
  )
});
