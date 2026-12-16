import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { ProjectTemplateV2DetailsPage } from "./ProjectTemplateV2DetailsPage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/secret-management/product-settings/project-templates-v2/$templateId"
)({
  staticData: { readiness: "full" },
  component: ProjectTemplateV2DetailsPage,
  validateSearch: zodValidator(z.object({ role: z.string().optional().catch(undefined) })),
  errorComponent: lazyRouteComponent(() => import("../../../../V4ErrorPage"), "V4ErrorPage")
});
