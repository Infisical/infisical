import { createFileRoute } from "@tanstack/react-router";

import { V4NotFoundPage } from "../../V4NotFoundPage";

export const Route = createFileRoute("/organizations/$orgId/$")({
  component: V4NotFoundPage
});
