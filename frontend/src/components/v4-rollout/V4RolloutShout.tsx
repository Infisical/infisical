import { useEffect, useState } from "react";
import { ArrowLeftRight, XIcon } from "lucide-react";

import { Button, IconButton } from "@app/components/v3";
import { hasV4Preference } from "@app/helpers/v4AppFlag";
import { dismissV4Shout, isV4ShoutDismissed } from "@app/helpers/v4Rollout";
import { analytics, AnalyticsEvent } from "@app/lib/analytics";

import { useSwitchToNewUi } from "./useSwitchToNewUi";
import { useV4Rollout } from "./useV4Rollout";

const VIEWED_THIS_SESSION_KEY = "v4-rollout-shout-viewed";

const SHOUT_DELAY_MS = 30_000;
const TICK_MS = 1_000;

const OVERLAY_SELECTOR = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';
const TEXT_ENTRY_SELECTOR = 'input:not([type="checkbox"], [type="radio"]), textarea';

// Kept outside React so a route that leaves the org layout and comes back doesn't restart the wait.
let visibleMs = 0;

const isUserBusy = () => {
  const active = document.activeElement;
  const isTyping =
    active instanceof HTMLElement &&
    (active.isContentEditable || active.matches(TEXT_ENTRY_SELECTOR));
  return isTyping || document.querySelector(OVERLAY_SELECTOR) !== null;
};

const useShoutDelay = (isEligible: boolean) => {
  const [isDue, setIsDue] = useState(false);

  useEffect(() => {
    if (!isEligible || isDue) return undefined;
    const interval = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      visibleMs += TICK_MS;
      if (visibleMs >= SHOUT_DELAY_MS && !isUserBusy()) setIsDue(true);
    }, TICK_MS);
    return () => window.clearInterval(interval);
  }, [isEligible, isDue]);

  return isDue;
};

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
  const { orgId, exposure, rolloutBucket, rolloutPercentage } = useV4Rollout();
  const switchToNewUi = useSwitchToNewUi("shout");
  const [isDismissed, setIsDismissed] = useState(() => hasV4Preference() || isV4ShoutDismissed());
  const isEligible = exposure !== undefined && !isDismissed;
  const isDue = useShoutDelay(isEligible);
  const isVisible = isEligible && isDue;

  useEffect(() => {
    if (!isVisible || !exposure || rolloutBucket === undefined || !markViewedThisSession(orgId))
      return;
    analytics.captureForOrganization(AnalyticsEvent.V4ShoutViewed, orgId, {
      rolloutBucket,
      rolloutPercentage,
      exposure
    });
  }, [isVisible, orgId, exposure, rolloutBucket, rolloutPercentage]);

  if (!isVisible || !exposure || rolloutBucket === undefined) return null;

  const dismiss = () => {
    const wasDismissed = isV4ShoutDismissed();
    dismissV4Shout();
    setIsDismissed(true);
    if (wasDismissed) return;
    analytics.captureForOrganization(AnalyticsEvent.V4ShoutDismissed, orgId, {
      rolloutBucket,
      rolloutPercentage,
      exposure
    });
  };

  return (
    <section
      aria-label="New UI"
      className="fixed right-4 bottom-4 left-4 z-40 flex animate-in gap-4 rounded-md border border-org/40 bg-popover p-5 text-foreground shadow-floating duration-300 fade-in-0 slide-in-from-bottom-4 in-data-[theme=light]:shadow-floating-light motion-reduce:animate-none sm:left-auto sm:w-[26rem]"
    >
      <div className="flex size-9 shrink-0 items-center justify-center rounded-md border border-org/25 bg-org/10 text-org">
        <ArrowLeftRight className="size-4" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h2 className="font-alliance text-lg leading-tight">Try the New UI</h2>
        <p className="text-sm text-accent">
          Applies to this browser. Switch back anytime from the top bar.
        </p>
        <Button
          variant="org"
          size="sm"
          className="mt-3 self-start"
          onClick={() => {
            setIsDismissed(true);
            switchToNewUi();
          }}
        >
          Switch to New UI
        </Button>
      </div>
      <IconButton
        variant="ghost"
        size="xs"
        className="-mt-1 -mr-1"
        aria-label="Dismiss"
        onClick={dismiss}
      >
        <XIcon />
      </IconButton>
    </section>
  );
};
