import { QueryClient } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";

import { setCertManagerActiveProjectCookie } from "@app/helpers/certManagerActiveProject";
import { fetchCertManagerInstanceAndMemberships } from "@app/hooks/api/certManagerInstance";

export type TRetiredLegacyPkiPageArgs = {
  context: { queryClient: QueryClient };
  params: { orgId: string };
  abortController: AbortController;
  location: { pathname: string };
};

// The router aborts the signal only until its loading page shows, and it follows a redirect thrown by a
// superseded beforeLoad, so the browser URL is checked too. A handler that awaited anything must neither
// pin nor redirect once this is true.
export const hasLeftRetiredLegacyPkiPage = ({
  abortController,
  location
}: Pick<TRetiredLegacyPkiPageArgs, "abortController" | "location">) =>
  abortController.signal.aborted || window.location.pathname !== location.pathname;

// Old certificate template and subscriber links open Applications, which only works on the org's active
// Certificate Manager project, while the link (or the user's last visit) may have pinned a legacy one.
// Another admin may have changed the active project since it was cached, so it is read fresh.
// Returns null when the user left before the lookup finished.
export const pickRetiredLegacyPkiDestination = async ({
  context,
  params: { orgId },
  abortController,
  location
}: TRetiredLegacyPkiPageArgs): Promise<"applications" | "projects" | null> => {
  const {
    instance: { activeProjectId },
    memberProjectIds
  } = await fetchCertManagerInstanceAndMemberships(context.queryClient, orgId, {
    freshInstance: true
  });
  if (hasLeftRetiredLegacyPkiPage({ abortController, location })) return null;
  if (!activeProjectId || !memberProjectIds.includes(activeProjectId)) return "projects";
  setCertManagerActiveProjectCookie(orgId, activeProjectId);
  return "applications";
};

export const redirectRetiredLegacyPkiPage = async (args: TRetiredLegacyPkiPageArgs) => {
  const { params } = args;
  const destination = await pickRetiredLegacyPkiDestination(args);
  if (destination === "projects") {
    throw redirect({ to: "/organizations/$orgId/projects", params, replace: true });
  }
  if (destination === "applications") {
    throw redirect({
      to: "/organizations/$orgId/cert-manager/applications",
      params,
      replace: true
    });
  }
};
