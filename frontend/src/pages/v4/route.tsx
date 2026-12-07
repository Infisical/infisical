import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { leaveV4WhenOff } from "@app/helpers/v4Bridge";

import { V4Root } from "./V4Root";

export const Route = createFileRoute("/v4")({
  beforeLoad: ({ location }) => leaveV4WhenOff(location),
  component: V4Root,
  pendingComponent: lazyRouteComponent(() => import("./V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("./V4ErrorPage"), "V4ErrorPage"),
  notFoundComponent: lazyRouteComponent(() => import("./V4NotFoundPage"), "V4NotFoundPage")
});
