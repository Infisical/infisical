import { redirect } from "@tanstack/react-router";

import { canPreviewV4States } from "@app/helpers/v4AppFlag";

export { canPreviewV4States, isV4AppEnabled } from "@app/helpers/v4AppFlag";

export const V4_DEMO_ORG_ID = "demo";

export type V4Mode = "demo" | "live";

export const assertDemoAvailable = () => {
  if (!canPreviewV4States()) throw redirect({ href: "/", replace: true });
};
