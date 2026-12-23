import { useLayoutEffect } from "react";
import { Outlet, useRouteContext } from "@tanstack/react-router";

import { analytics } from "@app/lib/analytics";

import { V4AppearanceUser } from "../data/session/appearance-user";
import { V4SessionContext } from "../data/session/contract";
import { demoSession } from "../data/session/demo";
import { LiveSessionProvider } from "../data/session/live";

export const V4AdminRoot = () => {
  const { v4Mode, organizationId } = useRouteContext({ from: "/admin" });
  useLayoutEffect(() => {
    if (v4Mode !== "live") return undefined;
    analytics.registerUiVersion("v4");
    return () => analytics.unregisterUiVersion();
  }, [v4Mode]);
  if (v4Mode === "demo") {
    return (
      <V4SessionContext value={demoSession}>
        <V4AppearanceUser />
        <Outlet />
      </V4SessionContext>
    );
  }
  return (
    <LiveSessionProvider organizationId={organizationId}>
      <V4AppearanceUser />
      <Outlet />
    </LiveSessionProvider>
  );
};
