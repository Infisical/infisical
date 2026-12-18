import { Check, Copy } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { copyToClipboard } from "@app/helpers/clipboard";
import { formatPermissionRequest } from "@app/helpers/permissionRequest";
import { useTimedReset } from "@app/hooks";

import { IconButton } from "../../generic/IconButton";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../generic/Tooltip";
import { cn } from "../../utils";
import {
  missingPermissionLabel,
  permissionRequestEntry,
  type TAccessRestrictedRequirement
} from "./permissionRequirements";

type Props = {
  missing: readonly TAccessRestrictedRequirement[];
  className?: string;
};

export const MissingPermissions = ({ missing, className }: Props) => {
  const [copied, , setCopied] = useTimedReset<boolean>({ initialState: false });
  const labels = missing.map(missingPermissionLabel);
  if (!labels.length) return null;
  const noun = labels.length > 1 ? "permissions" : "permission";
  const value = formatPermissionRequest(missing.map(permissionRequestEntry));
  return (
    <div
      className={cn(
        "@container/missing flex w-full min-w-0 items-start gap-2 rounded-md border border-border bg-container py-2 pr-2 pl-3 text-left",
        className
      )}
    >
      <dl
        aria-label={`Missing ${noun}`}
        className="grid min-w-0 flex-1 grid-cols-1 gap-x-3 py-0.5 font-mono text-xs leading-relaxed @md/missing:grid-cols-[max-content_minmax(0,1fr)]"
      >
        {labels.map((label) => (
          <div key={`${label.action}:${label.subject}`} className="contents [&:last-child>dd]:mb-0">
            <dt className="break-words text-muted">{label.action}</dt>
            <dd className="mb-1.5 break-words text-foreground @md/missing:mb-0">{label.subject}</dd>
          </div>
        ))}
      </dl>
      <Tooltip>
        <TooltipTrigger asChild>
          <IconButton
            variant="ghost"
            size="xs"
            aria-label="Copy request"
            onClick={async (event) => {
              try {
                await copyToClipboard(value, event.currentTarget);
                setCopied(true);
                createNotification({ type: "success", text: "Request copied" });
              } catch {
                createNotification({ type: "error", text: "Couldn't copy to clipboard" });
              }
            }}
          >
            {copied ? <Check /> : <Copy />}
          </IconButton>
        </TooltipTrigger>
        <TooltipContent>Copy request</TooltipContent>
      </Tooltip>
    </div>
  );
};
