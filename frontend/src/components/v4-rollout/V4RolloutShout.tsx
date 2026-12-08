import { useEffect, useState } from "react";
import { XIcon } from "lucide-react";

import {
  Button,
  Card,
  CardAction,
  CardDescription,
  CardHeader,
  CardTitle,
  IconButton
} from "@app/components/v3";
import { hasV4Preference } from "@app/helpers/v4AppFlag";
import { dismissV4Shout, isV4ShoutDismissed } from "@app/helpers/v4Rollout";
import { analytics, AnalyticsEvent } from "@app/lib/analytics";

import { useSwitchToNewUi } from "./useSwitchToNewUi";
import { useV4Rollout } from "./useV4Rollout";

const VIEWED_THIS_SESSION_KEY = "v4-rollout-shout-viewed";

const markViewedThisSession = (orgId: string) => {
  try {
    const key = `${VIEWED_THIS_SESSION_KEY}:${orgId}`;
    if (window.sessionStorage.getItem(key)) return false;
    window.sessionStorage.setItem(key, "true");
    return true;
  } catch {
    return false;
  }
};

export const V4RolloutShout = () => {
  const { orgId, isInRollout, rolloutBucket, rolloutPercentage } = useV4Rollout();
  const switchToNewUi = useSwitchToNewUi("shout");
  const [isDismissed, setIsDismissed] = useState(() => hasV4Preference() || isV4ShoutDismissed());
  const isVisible = isInRollout && !isDismissed;

  useEffect(() => {
    if (!isVisible || rolloutBucket === undefined || !markViewedThisSession(orgId)) return;
    analytics.captureForOrganization(AnalyticsEvent.V4ShoutViewed, orgId, {
      rolloutBucket,
      rolloutPercentage
    });
  }, [isVisible, orgId]);

  if (!isVisible || rolloutBucket === undefined) return null;

  const dismiss = () => {
    const wasDismissed = isV4ShoutDismissed();
    dismissV4Shout();
    setIsDismissed(true);
    if (wasDismissed) return;
    analytics.captureForOrganization(AnalyticsEvent.V4ShoutDismissed, orgId, {
      rolloutBucket,
      rolloutPercentage
    });
  };

  return (
    <Card
      role="region"
      aria-label="New UI"
      className="fixed right-4 bottom-4 left-4 z-40 gap-4 sm:left-auto sm:w-96"
    >
      <CardHeader>
        <CardTitle>Try the New UI</CardTitle>
        <CardDescription>Switch back anytime from the account menu.</CardDescription>
        <CardAction>
          <IconButton variant="ghost" size="xs" aria-label="Dismiss" onClick={dismiss}>
            <XIcon />
          </IconButton>
        </CardAction>
      </CardHeader>
      <Button variant="org" size="sm" className="self-start" onClick={switchToNewUi}>
        Switch
      </Button>
    </Card>
  );
};
