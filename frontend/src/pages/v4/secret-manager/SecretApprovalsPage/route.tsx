import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { SecretApprovalsPage } from "./SecretApprovalsPage";

const SecretApprovalPageQueryParams = z.object({
  requestId: z.string().catch(""),
  selectedTab: z.string().catch(""),
  focus: z.enum(["auto-approval"]).optional().catch(undefined),
  environment: z.string().optional().catch(undefined),
  search: z.string().optional().catch(undefined)
});

export const Route = createFileRoute(
  "/organizations/$orgId/projects/secret-management/$projectId/approval"
)({
  component: SecretApprovalsPage,
  validateSearch: zodValidator(SecretApprovalPageQueryParams),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
