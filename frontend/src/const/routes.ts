import { FileRouteTypes } from "@app/routeTree.gen";

const setRoute = <TFull extends FileRouteTypes["fullPaths"]>(path: TFull) => ({ path }) as const;

export const ROUTE_PATHS = Object.freeze({
  Auth: {
    PasswordSetupPage: setRoute("/password-setup")
  },
  SecretManager: {
    OverviewPage: setRoute("/organizations/$orgId/projects/secret-management/$projectId/overview")
  }
});
