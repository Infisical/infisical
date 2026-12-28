import { redirect } from "@tanstack/react-router";

import {
  hasLeftRetiredLegacyPkiPage,
  pickRetiredLegacyPkiDestination,
  TRetiredLegacyPkiPageArgs
} from "@app/helpers/retiredLegacyPkiRedirect";

import { v4Path } from "../../links";

// The demo org has no session to query instance state with, and its adapters serve Applications.
export const redirectRetiredLegacyPkiPageV4 = async (
  args: TRetiredLegacyPkiPageArgs & { context: { v4Mode: "demo" | "live" } }
) => {
  const { params } = args;
  const isDemo = args.context.v4Mode === "demo";
  // The route awaited this module's import, so the demo branch can also run after the user left.
  if (isDemo && hasLeftRetiredLegacyPkiPage(args)) return;
  const destination = isDemo ? "applications" : await pickRetiredLegacyPkiDestination(args);
  if (destination === "projects") {
    throw redirect({ to: v4Path("/organizations/$orgId/projects"), params, replace: true });
  }
  if (destination === "applications") {
    throw redirect({
      to: v4Path("/organizations/$orgId/cert-manager/applications"),
      params,
      replace: true
    });
  }
};
