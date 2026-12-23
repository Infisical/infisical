import { useEffect, useId, useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger
} from "@infisical/cipher/ui/popover";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { format, formatDistance } from "date-fns";
import { ClockAlertIcon } from "lucide-react";
import ms from "ms";

import { ProjectUserMembershipTemporaryMode } from "@app/hooks/api/projects/types";

import { NoExpiry } from "../../components/no-expiry";
import { grantSlug, isGrantExpired, type RoleGrant } from "../roles";

import styles from "./project.module.css";

export const RANGE_ERROR = "Only valid time values are accepted (1h, 20m, 2d).";

export const isValidRange = (value?: string) => {
  if (!value?.trim()) return false;
  const parsed = ms(value);
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0;
};

export type GrantDraft = {
  role: string;
  isTemporary: boolean;
  temporaryRange?: string;
  temporaryAccessStartTime?: string;
  temporaryAccessEndTime?: string;
};

export const permanent = (role: string): GrantDraft => ({ role, isTemporary: false });

export const withRange = (role: string, range: string): GrantDraft => {
  const start = Date.now();
  return {
    role,
    isTemporary: true,
    temporaryRange: range,
    temporaryAccessStartTime: new Date(start).toISOString(),
    temporaryAccessEndTime: new Date(start + ms(range)).toISOString()
  };
};

export const draftOf = (grant: RoleGrant): GrantDraft => ({
  role: grantSlug(grant),
  isTemporary: grant.isTemporary,
  temporaryRange: grant.temporaryRange ?? undefined,
  temporaryAccessStartTime: grant.temporaryAccessStartTime ?? undefined,
  temporaryAccessEndTime: grant.temporaryAccessEndTime ?? undefined
});

export const toRolesDto = (drafts: readonly GrantDraft[]) =>
  drafts.map((draft) =>
    draft.isTemporary && draft.temporaryRange
      ? {
          role: draft.role,
          isTemporary: true as const,
          temporaryMode: ProjectUserMembershipTemporaryMode.Relative,
          temporaryRange: draft.temporaryRange,
          temporaryAccessStartTime: draft.temporaryAccessStartTime ?? new Date().toISOString()
        }
      : { role: draft.role, isTemporary: false as const }
  );

export const durationOf = (grant: GrantDraft) => {
  if (!grant.isTemporary)
    return { text: "Permanent", tooltip: "Non-expiring access", expired: false };
  if (isGrantExpired(grant))
    return { text: "Access expired", tooltip: "Timed access expired", expired: true };
  const end = new Date(grant.temporaryAccessEndTime ?? "");
  return {
    text: formatDistance(end, Date.now()),
    tooltip: `Until ${format(end, "yyyy-MM-dd hh:mm:ss aaa")}`,
    expired: false
  };
};

export const DurationBadge = ({ grant }: { grant: GrantDraft }) => {
  const { text, tooltip, expired } = durationOf(grant);
  if (!grant.isTemporary) return <NoExpiry />;
  return (
    <Badge reason={tooltip} tone={expired ? "bad" : "warn"}>
      {expired ? <Icon icon={ClockAlertIcon} /> : <Icon name="clock" />}
      {text}
    </Badge>
  );
};

export const TimedAccessPanel = ({
  grant,
  title = "Configure timed access",
  applyLabel,
  removeLabel = "Remove duration",
  onApply,
  onRemove
}: {
  grant: GrantDraft;
  title?: string;
  applyLabel?: string;
  removeLabel?: string;
  onApply: (range: string) => void;
  onRemove: () => void;
}) => {
  const id = useId();
  const [draft, setDraft] = useState(grant.isTemporary ? (grant.temporaryRange ?? "1h") : "1h");
  const valid = isValidRange(draft);
  return (
    <Stack gap={12}>
      <PopoverHeader>
        <PopoverTitle>{title}</PopoverTitle>
      </PopoverHeader>
      {isGrantExpired(grant) && (
        <span>
          <Badge tone="bad">Expired</Badge>
        </span>
      )}
      <Field
        label="Validity"
        description="Use a duration such as 30m, 1h, or 3d."
        error={draft && !valid ? RANGE_ERROR : undefined}
      >
        <Input
          id={`${id}-validity`}
          value={draft}
          invalid={Boolean(draft) && !valid}
          onChange={(event) => setDraft(event.target.value)}
        />
      </Field>
      <Inline gap={8}>
        <Button
          size="xs"
          variant="outline"
          disabledReason={
            (!valid && (draft ? "Fix the duration first" : "Enter a duration first")) || undefined
          }
          onClick={() => onApply(draft)}
        >
          {applyLabel ?? (grant.isTemporary ? "Restart" : "Configure")}
        </Button>
        {grant.isTemporary && (
          <Button size="xs" variant="danger-ghost" onClick={onRemove}>
            {removeLabel}
          </Button>
        )}
      </Inline>
    </Stack>
  );
};

export const DurationPicker = ({
  grant,
  disabledReason,
  label,
  defaultOpen = false,
  onChange
}: {
  grant: GrantDraft;
  disabledReason?: string;
  label: string;
  defaultOpen?: boolean;
  onChange: (next: GrantDraft) => void;
}) => {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!defaultOpen) return undefined;
    const timer = window.setTimeout(() => setOpen(true), 400);
    return () => window.clearTimeout(timer);
  }, [defaultOpen]);
  const { text, tooltip, expired } = durationOf(grant);
  const clockIcon = expired ? ClockAlertIcon : "clock";
  const trigger = (
    <PopoverTrigger asChild>
      <Button
        layout="trigger"
        variant="outline"
        icon={grant.isTemporary ? clockIcon : undefined}
        disabledReason={disabledReason}
        aria-label={`${label}: ${text}`}
      >
        {text}
      </Button>
    </PopoverTrigger>
  );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {disabledReason ? trigger : <Tooltip content={tooltip}>{trigger}</Tooltip>}
      <PopoverContent side="right" align="start" className={styles.panel}>
        <TimedAccessPanel
          key={String(open)}
          grant={grant}
          onApply={(range) => {
            onChange(withRange(grant.role, range));
            setOpen(false);
          }}
          onRemove={() => {
            onChange(permanent(grant.role));
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
};
