import { useEffect, useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { XIcon } from "lucide-react";

import { isDefaultedToV4, isV4Enforced } from "@app/helpers/v4AppFlag";
import { useV4Flags } from "@app/helpers/v4Flags";
import { isOrgInV4Rollout } from "@app/helpers/v4Rollout";
import { analytics, AnalyticsEvent } from "@app/lib/analytics";

import { useV4Adapter, useV4Mode } from "../data/adapters";
import { useV4Session } from "../data/session/contract";

import styles from "./feedback.module.css";

const WELCOME_DISMISSED_KEY = "v4-welcome-dismissed";
const WELCOME_VIEWED_KEY = "v4-welcome-viewed";

const readFlag = (storage: Storage, key: string) => {
  try {
    return storage.getItem(key) === "1";
  } catch {
    return true;
  }
};

const writeFlag = (storage: Storage, key: string) => {
  try {
    storage.setItem(key, "1");
  } catch {
    // The card still hides for this page view.
  }
};

/** Whether the top bar shows a Switch to classic UI button: the prominent rollout display, or a user v4 opened by default. */
export const useClassicSwitchInTopBar = () => {
  const live = useV4Mode() === "live";
  const { organization } = useV4Session();
  const shell = useV4Adapter("shell");
  const { data: serverConfig } = shell.useServerConfig();
  const { data: currentOrg } = useV4Adapter("org").useOrganization(organization.id);
  const flags = useV4Flags();
  const rolloutOrgId = currentOrg?.rootOrgId ?? organization.id;
  const inRollout = isOrgInV4Rollout(rolloutOrgId, serverConfig?.v4RolloutPercentage);
  return live && (inRollout || flags.prominentSwitch || isDefaultedToV4() || isV4Enforced());
};

/** Greets someone v4 opened by default, until they dismiss it or choose a UI themselves. */
export function V4WelcomeCard() {
  const live = useV4Mode() === "live";
  const { organization } = useV4Session();
  const { defaultCohort } = useV4Flags();
  const [dismissed, setDismissed] = useState(() =>
    readFlag(window.localStorage, WELCOME_DISMISSED_KEY)
  );
  const visible = live && defaultCohort && isDefaultedToV4() && !dismissed;

  useEffect(() => {
    if (!visible || readFlag(window.sessionStorage, WELCOME_VIEWED_KEY)) return;
    writeFlag(window.sessionStorage, WELCOME_VIEWED_KEY);
    analytics.captureForOrganization(AnalyticsEvent.V4WelcomeViewed, organization.id, {});
  }, [visible, organization.id]);

  if (!visible) return null;

  const dismiss = () => {
    const wasDismissed = readFlag(window.localStorage, WELCOME_DISMISSED_KEY);
    writeFlag(window.localStorage, WELCOME_DISMISSED_KEY);
    setDismissed(true);
    if (!wasDismissed)
      analytics.captureForOrganization(AnalyticsEvent.V4WelcomeDismissed, organization.id, {});
  };

  return (
    <div role="region" aria-label="Welcome to v4" className={styles.card}>
      <Card
        title="Welcome to v4"
        action={
          <Button
            variant="ghost"
            size="icon-xs"
            icon={XIcon}
            iconOnly
            aria-label="Dismiss"
            onClick={dismiss}
          />
        }
      >
        We&apos;re testing the new interface. Leave feedback from the help menu at the bottom left,
        or go back to Classic from the top bar.
      </Card>
    </div>
  );
}
