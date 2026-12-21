import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { MemberDetailsByIDPage } from "../MemberDetailsByIDPage";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/agent-vault/$projectId/members/$membershipId"
)({
  component: MemberDetailsByIDPage,
  errorComponent: lazyRouteComponent(() => import("../../../V4ErrorPage"), "V4ErrorPage")
});
