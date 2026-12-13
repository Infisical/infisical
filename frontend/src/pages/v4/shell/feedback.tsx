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

const FEEDBACK_ASK_AFTER_DAYS: number | null = 3;

const ASK_STORAGE_KEY = "v4-feedback-ask";

const sentiments: { value: FeedbackSentiment; label: string; icon: LucideIcon }[] = [
  { value: "Positive", label: "Positive", icon: SmileIcon },
  { value: "Neutral", label: "Neutral", icon: MehIcon },
  { value: "Negative", label: "Negative", icon: FrownIcon }
];

type AskState = { days: string[]; done: boolean };

const readAsk = (): AskState => {
  try {
    const stored = JSON.parse(localStorage.getItem(ASK_STORAGE_KEY) ?? "null") as AskState | null;
    return stored && Array.isArray(stored.days) ? stored : { days: [], done: false };
  } catch {
    return { days: [], done: false };
  }
};

const askToday = () => {
  if (FEEDBACK_ASK_AFTER_DAYS === null) return false;
  const state = readAsk();
  if (state.done) return false;
  const today = new Date().toISOString().slice(0, 10);
  const days = state.days.includes(today) ? state.days : [...state.days, today];
  const due = days.length >= FEEDBACK_ASK_AFTER_DAYS;
  try {
    localStorage.setItem(
      ASK_STORAGE_KEY,
      JSON.stringify({ days: days.slice(-FEEDBACK_ASK_AFTER_DAYS), done: due })
    );
  } catch {
    return false;
  }
  return due;
};

export const useFeedback = () => {
  const mode = useV4Mode();
  const available = mode === "demo" || analytics.isFeedbackAvailable();
  const [open, setOpen] = useState(false);
  const [prompted, setPrompted] = useState(false);

  useEffect(() => {
    if (mode !== "live" || !available || !askToday()) return;
    setPrompted(true);
    setOpen(true);
  }, [mode, available]);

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
