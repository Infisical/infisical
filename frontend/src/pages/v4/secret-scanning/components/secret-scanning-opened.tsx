import { useEffect, useRef } from "react";
import { useRouterState } from "@tanstack/react-router";

import { analytics, AnalyticsEvent } from "@app/lib/analytics";

import { useV4Adapter, useV4Mode } from "../../data/adapters";
import { v4Path } from "../../links";

const isSecretScanningPath = (pathname: string, orgId: string) =>
  pathname.startsWith(v4Path(`/organizations/${orgId}/secret-scanning/`));

export const SecretScanningOpenedTracker = ({ orgId }: { orgId: string }) => {
  const live = useV4Mode() === "live";
  const inProduct = useRouterState({
    select: (state) => isSecretScanningPath(state.location.pathname, orgId)
  });
  const { data: subscription } = useV4Adapter("shell").useSubscription(orgId);
  const openedOrgRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!inProduct) {
      openedOrgRef.current = undefined;
      return;
    }
    if (!live || !subscription || openedOrgRef.current === orgId) return;
    openedOrgRef.current = orgId;
    analytics.captureForOrganization(AnalyticsEvent.SecretScanningOpened, orgId, {
      hasSecretScanning: Boolean(subscription.secretScanning),
      plan: subscription.slug ?? "free"
    });
  }, [inProduct, live, subscription, orgId]);

  return null;
};
