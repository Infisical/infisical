import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { ProjectType } from "@app/hooks/api/projects/types";

import { withOrgProductScope } from "../../../access/project/product-scope";
import { GroupDetailsByIDPage } from "../GroupDetailsByIDPage";

export const Route = createFileRoute("/organizations/$orgId/secret-scanning/groups/$groupId")({
  component: withOrgProductScope(ProjectType.SecretScanning, GroupDetailsByIDPage),
  errorComponent: lazyRouteComponent(() => import("../../../V4ErrorPage"), "V4ErrorPage")
});
