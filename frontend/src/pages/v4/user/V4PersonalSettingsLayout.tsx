import { type ReactNode, useLayoutEffect } from "react";
import { Outlet, useRouteContext } from "@tanstack/react-router";

import { analytics } from "@app/lib/analytics";

import { V4AppearanceUser } from "../data/session/appearance-user";
import { V4SessionContext } from "../data/session/contract";
import { demoSession } from "../data/session/demo";
import { LiveSessionProvider } from "../data/session/live";
import { V4Shell } from "../shell/V4Shell";

const SessionProvider = ({ children }: { children: ReactNode }) => {
  const { v4Mode, organizationId } = useRouteContext({ from: "/personal-settings" });
  if (v4Mode === "demo") {
    return <V4SessionContext value={demoSession}>{children}</V4SessionContext>;
  }
  return <LiveSessionProvider organizationId={organizationId!}>{children}</LiveSessionProvider>;
};

export const V4PersonalSettingsLayout = () => {
  const { v4Mode } = useRouteContext({ from: "/personal-settings" });
  useLayoutEffect(() => {
    if (v4Mode !== "live") return undefined;
    analytics.registerUiVersion("v4");
    return () => analytics.unregisterUiVersion();
  }, [v4Mode]);
  return (
    <SessionProvider>
      <V4AppearanceUser />
      <V4Shell banners="personal" nav={{ crumbs: [{ label: "Personal settings" }] }}>
        <Outlet />
      </V4Shell>
    </SessionProvider>
  );
};
