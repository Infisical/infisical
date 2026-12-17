import { copyToClipboard } from "@app/helpers/clipboard";

import { createNotification } from "./Notifications";

// Copies text and shows an error notification when the browser refuses, so a caller only handles
// success. Resolves to whether the text was copied.
export const copyToClipboardOrNotify = async (
  text: string,
  failureText = "Couldn't copy to clipboard"
) => {
  try {
    await copyToClipboard(text);
    return true;
  } catch {
    createNotification({ type: "error", text: failureText });
    return false;
  }
};
