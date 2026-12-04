import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { CertManagerAuditLogsPage } from "../AuditLogsPage";

export const Route = createFileRoute("/v4/organizations/$orgId/cert-manager/audit-logs")({
  staticData: { readiness: "full" },
  component: CertManagerAuditLogsPage,
  validateSearch: zodValidator(z.object({ selectedTab: z.string().catch("audit-logs") })),
  beforeLoad: async (ctx) => {
    const { redirectSettingsTab } = await import("../settings-redirect");
    redirectSettingsTab("audit-logs")(ctx);
  },
  errorComponent: lazyRouteComponent(() => import("../../../V4ErrorPage"), "V4ErrorPage")
});
