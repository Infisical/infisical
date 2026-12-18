import { ReactNode } from "react";
import { type IconDefinition } from "@fortawesome/free-solid-svg-icons";
import { toast } from "sonner";

import { copyToClipboard } from "@app/helpers/clipboard";
import { isV4Href } from "@app/helpers/v4Bridge";

import { ClassicNotificationBody } from "./ClassicNotifications";

// The Cipher Toaster's id (TOASTER_ID in @infisical/cipher/ui/sonner), which main code may not import.
const CIPHER_TOASTER_ID = "cipher";

export type NotificationType = "success" | "error" | "info" | "warning" | "loading" | "default";

export type TNotification = {
  title?: string;
  text: ReactNode;
  children?: ReactNode;
  callToAction?: ReactNode;
  copyActions?: { icon?: IconDefinition; value: string; name: string; label?: string }[];
};

// Back-compat shim for the old react-toastify second argument. Only `autoClose` is ever passed
// at call sites; it maps to sonner's `duration`.
type TNotificationOptions = {
  autoClose?: number | false;
  duration?: number;
};

const toastByType = {
  success: toast.success,
  error: toast.error,
  info: toast.info,
  warning: toast.warning,
  loading: toast.loading,
  default: toast.message
} satisfies Record<NotificationType, typeof toast.message>;

export const createNotification = (
  {
    title,
    text,
    children,
    callToAction,
    copyActions,
    type = "info"
  }: TNotification & { type?: NotificationType },
  options: TNotificationOptions = {}
) => {
  // When a title is present it becomes sonner's headline and the text drops into the body;
  // otherwise the text itself is the headline.
  const bodyText = title ? text : undefined;
  const hasBody = Boolean(bodyText || children || callToAction || copyActions);

  const onV4 = isV4Href(window.location.pathname);
  const errorDuration = onV4 ? Infinity : 8000;
  const duration =
    type === "loading" || options.autoClose === false
      ? Infinity
      : (options.duration ?? options.autoClose ?? (type === "error" ? errorDuration : 3000));

  const notify = toastByType[type] ?? toast.message;

  if (onV4) {
    const copy = copyActions?.[0];
    return notify(title || text, {
      description:
        children || callToAction ? (
          <>
            {bodyText}
            {children}
            {callToAction}
          </>
        ) : (
          bodyText
        ),
      action: copy && {
        label: `Copy ${copy.name}`,
        onClick: (event) => {
          event.preventDefault();
          copyToClipboard(copy.value)
            .then(() => toast.success(`Copied ${copy.name}`, { toasterId: CIPHER_TOASTER_ID }))
            .catch(() =>
              toast.error(`Couldn't copy ${copy.name}`, {
                toasterId: CIPHER_TOASTER_ID,
                duration: Infinity
              })
            );
        }
      },
      duration,
      toasterId: CIPHER_TOASTER_ID
    });
  }

  return notify(title || text, {
    description: hasBody ? (
      <ClassicNotificationBody
        text={bodyText}
        callToAction={callToAction}
        copyActions={copyActions}
      >
        {children}
      </ClassicNotificationBody>
    ) : undefined,
    duration
  });
};

// Imperatively dismiss a toast by the id returned from `createNotification`. Keeps the
// sonner dependency encapsulated in this module.
export const dismissNotification = (id: string | number) => toast.dismiss(id);
