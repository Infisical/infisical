import { createFileRoute } from "@tanstack/react-router";

import { V4AdminShell } from "../V4AdminShell";

export const Route = createFileRoute("/admin/_v4-admin-shell")({
  component: V4AdminShell
});
