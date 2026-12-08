import { ReactNode } from "react";
import { format, formatDistanceToNowStrict } from "date-fns";
import { BookOpenIcon } from "lucide-react";

import { Badge, HoverCard, HoverCardContent, HoverCardTrigger } from "@app/components/v3";

type HealthVariant = "success" | "danger" | "warning";

export const heartbeatText = (date: string | null | undefined) =>
  date
    ? `${formatDistanceToNowStrict(new Date(date), { addSuffix: true })} (${format(new Date(date), "MMM d, p")})`
    : "None received";

export const HealthHoverCard = ({
  variant,
  icon,
  label,
  meaning,
  heartbeats,
  docsHref
}: {
  variant: HealthVariant;
  icon?: ReactNode;
  label: string;
  meaning: string;
  heartbeats?: { label?: string; value: string; healthy?: boolean }[];
  docsHref: string;
}) => (
  <HoverCard openDelay={150} closeDelay={100}>
    <HoverCardTrigger asChild>
      <Badge asChild variant={variant} iconPosition={icon ? "left" : undefined}>
        <button type="button" className="cursor-default">
          {icon}
          <span className="underline decoration-dotted underline-offset-2">{label}</span>
        </button>
      </Badge>
    </HoverCardTrigger>
    <HoverCardContent align="start" className="w-72">
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium text-foreground">{label}</span>
          <p className="text-xs text-muted">{meaning}</p>
        </div>
        {heartbeats && heartbeats.length > 0 && (
          <div className="flex flex-col gap-1 text-xs">
            <span className="text-muted">Last heartbeat</span>
            {heartbeats.map((heartbeat) => (
              <div key={heartbeat.label ?? "heartbeat"} className="flex gap-2">
                {heartbeat.label && (
                  <span className="w-12 shrink-0 text-muted">{heartbeat.label}</span>
                )}
                <span className={heartbeat.healthy === false ? "text-danger" : "text-foreground"}>
                  {heartbeat.value}
                </span>
              </div>
            ))}
          </div>
        )}
        <a
          href={docsHref}
          target="_blank"
          rel="noreferrer"
          className="inline-flex w-fit items-center gap-1 text-xs text-foreground underline underline-offset-2 hover:text-foreground/80"
        >
          <BookOpenIcon className="size-3" />
          Deployment Docs
        </a>
      </div>
    </HoverCardContent>
  </HoverCard>
);
