export type V4QueryResult<TData> = {
  data: TData | undefined;
  isPending: boolean;
  error: unknown;
  isPlaceholderData?: boolean;
};

/** A query a page can retry after a failed load, or reload to get the latest saved version. */
export type V4RefetchableQuery<TData> = V4QueryResult<TData> & {
  isFetching: boolean;
  /** Resolves with the error, and the previous data, when the reload fails. */
  refetch: () => Promise<{ data?: TData; error: unknown }>;
};

/**
 * Live mode defaults skipErrorToast to true (live-query-client.ts); false restores main's toast.
 * Reaches the mutation only where the live hook takes meta; hooks with no options ignore it.
 */
export type V4MutationOptions = { meta?: { skipErrorToast?: boolean } };

export const withMutationMeta =
  <TResult>(hook: (args: { options: { meta?: V4MutationOptions["meta"] } }) => TResult) =>
  (options?: V4MutationOptions) =>
    hook({ options: { meta: options?.meta } });

export type V4Mutation<TVariables, TData = unknown> = (options?: V4MutationOptions) => {
  mutateAsync: (variables: TVariables) => Promise<TData>;
  isPending: boolean;
};
