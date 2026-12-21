import { createFileRoute } from "@tanstack/react-router";

// The new UI was served under /v4 while it rolled out. Those links and bookmarks now open the same
// page at its root path. The raw URL is kept, because a router redirect re-encodes the query from
// its parsed values and OAuth parameters such as state must pass through unchanged.
export const Route = createFileRoute("/v4/$")({
  beforeLoad: () => {
    const { pathname, search, hash } = window.location;
    window.location.replace(`${pathname.replace(/^\/v4(?=\/|$)/, "") || "/"}${search}${hash}`);
    return new Promise<never>(() => {});
  }
});
