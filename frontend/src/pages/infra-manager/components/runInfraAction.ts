import { isAxiosError } from "axios";

import { createNotification } from "@app/components/notifications";

// Resolves to whether the action succeeded, so a dialog can stay open when it did not.
export const runInfraAction = async (action: Promise<unknown>, successText?: string) => {
  try {
    await action;
    if (successText) createNotification({ text: successText, type: "success" });
    return true;
  } catch (error) {
    const message: unknown = isAxiosError(error) ? error.response?.data?.message : undefined;
    createNotification({
      text: typeof message === "string" && message ? message : "Something went wrong. Try again.",
      type: "error"
    });
    return false;
  }
};
