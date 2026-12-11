import { createFileRoute } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { ApplicationsPage } from "./ApplicationsPage";

const SearchSchema = z.object({
  search: z.string().optional()
});

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/cert-manager/_cert-manager-layout/applications/"
)({
  component: ApplicationsPage,
  validateSearch: zodValidator(SearchSchema),
  beforeLoad: ({ context }) => ({
    breadcrumbs: [...context.breadcrumbs, { label: "Applications" }]
  })
});
