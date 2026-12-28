export const showingStatus = (shown: number, total: number, noun: string, hasMore = false) =>
  `Showing ${shown.toLocaleString()} of ${total.toLocaleString()}${hasMore ? "+" : ""} ${noun}`;
