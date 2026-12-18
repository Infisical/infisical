import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/cert-manager/subscribers/$subscriberName"
)({
  staticData: { readiness: "full", picksCertManagerInstance: true },
  // Loaded lazily: the bundle fence keeps v4 modules other than route files out of main's bundle.
  beforeLoad: async (args) => {
    const { redirectRetiredLegacyPkiPageV4 } = await import("../retired-legacy-pki-redirect");
    return redirectRetiredLegacyPkiPageV4(args);
  },
  errorComponent: lazyRouteComponent(() => import("../../../V4ErrorPage"), "V4ErrorPage")
});
