import { type ReactNode, useLayoutEffect } from "react";
import { Toaster } from "@infisical/cipher/ui/sonner";
import { Outlet, useMatches, useParams, useRouteContext } from "@tanstack/react-router";

import { analytics } from "@app/lib/analytics";

import { V4SessionContext } from "../data/session/contract";
import { useDemoSession } from "../data/session/demo";
import { LiveSessionProvider } from "../data/session/live";
import { SecretScanningOpenedTracker } from "../secret-scanning/components/secret-scanning-opened";
import { V4Shell } from "../shell/V4Shell";

declare module "@tanstack/react-router" {
  interface StaticDataRouteOption {
    fullScreen?: boolean;
  }
}

const SessionProvider = ({ children }: { children: ReactNode }) => {
  const context = useRouteContext({ from: "/v4/organizations/$orgId" });
  const demoSession = useDemoSession();
  if (context.v4Mode === "demo") {
    return <V4SessionContext value={demoSession}>{children}</V4SessionContext>;
  }
  return (
    <LiveSessionProvider organizationId={context.organizationId!}>{children}</LiveSessionProvider>
  );
};

export const V4OrganizationLayout = () => {
  const { v4Mode } = useRouteContext({ from: "/v4/organizations/$orgId" });
  const { orgId } = useParams({ from: "/v4/organizations/$orgId" });
  const fullScreen = useMatches({ select: (matches) => matches.at(-1)?.staticData.fullScreen });
  useLayoutEffect(() => {
    if (v4Mode !== "live") return undefined;
    analytics.registerUiVersion("v4");
    return () => analytics.unregisterUiVersion();
  }, [v4Mode]);
  return (
    <SessionProvider>
      {v4Mode === "live" && <SecretScanningOpenedTracker orgId={orgId} />}
      {fullScreen ? (
        <>
          <Outlet />
          <Toaster />
        </>
      ) : (
        <V4Shell>
          <Outlet />
        </V4Shell>
      )}
    </SessionProvider>
  );
};
