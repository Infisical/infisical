import { CheckIcon, CopyIcon } from "lucide-react";
import { twMerge } from "tailwind-merge";

import { IconButton } from "@app/components/v3/generic/IconButton";
import { Toaster } from "@app/components/v3/generic/Toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3/generic/Tooltip";
import { useTheme } from "@app/context/ThemeContext";
import { copyToClipboard } from "@app/helpers/clipboard";
import { useTimedReset } from "@app/hooks";

import type { TNotification } from "./Notifications";

// v3 copy button used inside toast bodies (e.g. the request-id copy on error toasts).
const ToastCopyButton = ({ value, name }: { value: string; name: string }) => {
  const [copyText, isCopying, setCopyText] = useTimedReset<string>({
    initialState: `Copy ${name}`
  });

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <IconButton
          aria-label={copyText}
          variant="ghost-muted"
          size="xs"
          className="size-5"
          onClick={(e) => {
            e.stopPropagation();
            copyToClipboard(value, e.currentTarget)
              .then(() => setCopyText("Copied"))
              .catch(() => {
                // clipboard write failed (e.g. denied permissions); leave the state unchanged
              });
          }}
        >
          {isCopying ? <CheckIcon className="size-3!" /> : <CopyIcon className="size-3!" />}
        </IconButton>
      </TooltipTrigger>
      {/* Render above the sonner toaster (z-index 999999999) so the tooltip isn't occluded. */}
      <TooltipContent className="z-[2147483647]">{copyText}</TooltipContent>
    </Tooltip>
  );
};

// Everything that renders below sonner's headline: the body text (only when a title takes
// the headline), children, the call-to-action and the copy buttons.
export const ClassicNotificationBody = ({
  text,
  children,
  callToAction,
  copyActions
}: Omit<TNotification, "title">) => (
  <div className="msg-container">
    {text && <div className="whitespace-pre-line">{text}</div>}
    {children && <div className="mt-2">{children}</div>}
    {(callToAction || copyActions) && (
      <div
        className={twMerge(
          "mt-2 flex w-full flex-row items-end gap-2",
          callToAction ? "h-7 justify-between" : "h-5 justify-end"
        )}
      >
        {callToAction}
        {copyActions && (
          <div
            className={twMerge("flex flex-row items-center gap-2", callToAction ? "h-7" : "h-5")}
          >
            {copyActions.map((action) => (
              <div className="flex flex-row items-center gap-1.5" key={`copy-${action.name}`}>
                {action.label && <span className="ml-2 text-xs text-muted">{action.label}</span>}
                <ToastCopyButton value={action.value} name={action.name} />
              </div>
            ))}
          </div>
        )}
      </div>
    )}
  </div>
);

// All styling/position/close-button config lives in the v3 Toaster itself.
export const NotificationContainer = () => {
  const { theme } = useTheme();
  return <Toaster theme={theme} />;
};
