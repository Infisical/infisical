import { useEffect, useRef, useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Textarea } from "@infisical/cipher/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@infisical/cipher/ui/toggle-group";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { useAppShell } from "@infisical/cipher/ui/top-bar";
import { useRouterState } from "@tanstack/react-router";
import { FrownIcon, type LucideIcon, MehIcon, SmileIcon, XIcon } from "lucide-react";

import {
  analytics,
  FEEDBACK_MAX_LENGTH,
  type FeedbackSentiment,
  routePattern
} from "@app/lib/analytics";

import { useV4Adapter, useV4Mode } from "../data/adapters";
import { useV4Session } from "../data/session/contract";

import styles from "./feedback.module.css";

const SENT_AUTO_DISMISS_MS = 3000;

const ASK_AFTER_MS = 5 * 60_000;
const IDLE_MS = 60_000;
const PAUSE_MS = 2_000;
const ASK_STORAGE_KEY = "v4-feedback-ask";
const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchmove"];

const sentiments: { value: FeedbackSentiment; label: string; icon: LucideIcon }[] = [
  { value: "Positive", label: "Positive", icon: SmileIcon },
  { value: "Neutral", label: "Neutral", icon: MehIcon },
  { value: "Negative", label: "Negative", icon: FrownIcon }
];

type AskState = { activeMs: number; done: boolean };

const readAsk = (): AskState => {
  try {
    const stored = JSON.parse(localStorage.getItem(ASK_STORAGE_KEY) ?? "null") as AskState | null;
    return {
      activeMs: stored && Number.isFinite(stored.activeMs) ? stored.activeMs : 0,
      done: stored?.done === true
    };
  } catch {
    return { activeMs: 0, done: false };
  }
};

const isUserBusy = () => {
  const active = document.activeElement;
  const typing =
    active instanceof HTMLElement &&
    (active.isContentEditable ||
      active.matches('input:not([type="checkbox"], [type="radio"]), textarea'));
  return (
    typing ||
    !!document.querySelector(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-label="Welcome to v4"]'
    )
  );
};

export const useFeedback = () => {
  const mode = useV4Mode();
  const available = mode === "demo" || analytics.isFeedbackAvailable();
  const [open, setOpen] = useState(false);
  const [prompted, setPrompted] = useState(false);

  useEffect(() => {
    if (mode !== "live" || !available || open || readAsk().done) return undefined;

    let lastActivity = 0;
    let checkpoint = 0;
    let interval: number | undefined;

    const record = (canPrompt: boolean) => {
      const now = performance.now();
      const state = readAsk();
      if (state.done) return;
      const elapsed = Math.min(now, lastActivity + IDLE_MS) - checkpoint;
      checkpoint = now;
      const activeMs = Math.min(ASK_AFTER_MS, state.activeMs + elapsed);
      const done =
        canPrompt && activeMs >= ASK_AFTER_MS && now - lastActivity >= PAUSE_MS && !isUserBusy();
      if (!done && activeMs === state.activeMs) return;
      try {
        localStorage.setItem(ASK_STORAGE_KEY, JSON.stringify({ activeMs, done }));
      } catch {
        return;
      }
      if (done) {
        setPrompted(true);
        setOpen(true);
      }
    };
    const pause = () => {
      if (interval === undefined) return;
      window.clearInterval(interval);
      interval = undefined;
      record(false);
    };
    const tick = () => {
      if (document.hidden || !document.hasFocus() || performance.now() - lastActivity >= IDLE_MS) {
        pause();
        return;
      }
      record(true);
    };
    const onActivity = () => {
      if (document.hidden || !document.hasFocus()) return;
      const now = performance.now();
      if (now - lastActivity >= IDLE_MS) pause();
      lastActivity = now;
      if (interval !== undefined) return;
      checkpoint = now;
      interval = window.setInterval(tick, 1000);
    };

    ACTIVITY_EVENTS.forEach((event) =>
      window.addEventListener(event, onActivity, { capture: true, passive: true })
    );
    window.addEventListener("blur", pause);
    document.addEventListener("visibilitychange", pause);
    return () => {
      pause();
      ACTIVITY_EVENTS.forEach((event) => window.removeEventListener(event, onActivity, true));
      window.removeEventListener("blur", pause);
      document.removeEventListener("visibilitychange", pause);
    };
  }, [mode, available, open]);

  return {
    available,
    open,
    prompted,
    show: () => {
      setPrompted(false);
      setOpen(true);
    },
    close: () => setOpen(false)
  };
};

export function FeedbackCard({
  open,
  prompted,
  onClose
}: {
  open: boolean;
  prompted: boolean;
  onClose: () => void;
}) {
  const mode = useV4Mode();
  const { user, organization } = useV4Session();
  const { data: subscription } = useV4Adapter("shell").useSubscription(organization.id);
  const routeId = useRouterState({ select: (state) => state.matches.at(-1)?.routeId ?? "" });
  const [feedback, setFeedback] = useState("");
  const [sentiment, setSentiment] = useState<FeedbackSentiment>();
  const [error, setError] = useState<string>();
  const [sent, setSent] = useState(false);
  const dismissTimeout = useRef<ReturnType<typeof setTimeout>>(undefined);

  const setNavigationOpen = useAppShell()?.setNavigationOpen;

  useEffect(() => () => clearTimeout(dismissTimeout.current), []);
  useEffect(() => {
    if (open) setNavigationOpen?.(false);
  }, [open, setNavigationOpen]);

  if (!open) return null;

  const close = () => {
    clearTimeout(dismissTimeout.current);
    setSent(false);
    setError(undefined);
    onClose();
  };
  const send = () => {
    if (!feedback.trim()) {
      setError("Write some feedback first");
      return;
    }
    if (mode === "live")
      analytics.captureFeedback(organization.id, {
        feedback,
        sentiment,
        page: routePattern(routeId),
        uiVersion: "v4",
        orgName: organization.name,
        orgPlan: subscription?.slug,
        submitterName: user.name,
        submitterEmail: user.email
      });
    setFeedback("");
    setSentiment(undefined);
    setSent(true);
    dismissTimeout.current = setTimeout(close, SENT_AUTO_DISMISS_MS);
  };

  let title = "Send feedback";
  if (sent) title = "Thanks for the feedback";
  else if (prompted) title = "How's the new UI working for you?";

  return (
    <div role="region" aria-label="Send feedback" className={styles.card}>
      <Card
        title={title}
        action={
          <Button
            variant="ghost"
            size="icon-xs"
            icon={XIcon}
            iconOnly
            aria-label="Close"
            onClick={close}
          />
        }
        footer={
          sent ? undefined : (
            <div className={styles.footer}>
              <ToggleGroup
                type="single"
                size="sm"
                aria-label="Sentiment"
                value={sentiment ?? ""}
                onValueChange={(value) => setSentiment((value || undefined) as FeedbackSentiment)}
              >
                {sentiments.map((option) => (
                  <Tooltip key={option.value} content={option.label}>
                    <ToggleGroupItem value={option.value} aria-label={option.label}>
                      <Icon icon={option.icon} />
                    </ToggleGroupItem>
                  </Tooltip>
                ))}
              </ToggleGroup>
              <Button variant="primary" size="sm" onClick={send}>
                Send
              </Button>
            </div>
          )
        }
      >
        {!sent && (
          <Field
            description="Sent to the Infisical team with your name and email. Don't include secrets."
            error={error}
          >
            <Textarea
              aria-label="Feedback"
              placeholder="What's working, what isn't, what's missing?"
              placeholderShort="Your feedback"
              rows={3}
              maxRows={8}
              maxLength={FEEDBACK_MAX_LENGTH}
              value={feedback}
              autoFocus
              onKeyDown={(event) => {
                if (event.key === "Escape") close();
              }}
              onChange={(event) => {
                setFeedback(event.target.value);
                setError(undefined);
              }}
            />
          </Field>
        )}
      </Card>
    </div>
  );
}
