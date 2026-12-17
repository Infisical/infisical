import { createFileRoute } from "@tanstack/react-router";

import { redirectRetiredLegacyPkiPage } from "@app/helpers/retiredLegacyPkiRedirect";

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/cert-manager/subscribers/$subscriberName"
)({
  beforeLoad: redirectRetiredLegacyPkiPage
});
