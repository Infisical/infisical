import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";

import { pamSheetSearchParams } from "@app/hooks/usePamSheetState";

import { PamMyAccountsPage } from "./PamMyAccountsPage";

export const Route = createFileRoute("/organizations/$orgId/pam/accounts/my-accounts")({
  component: PamMyAccountsPage,
  validateSearch: zodValidator(pamSheetSearchParams),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
