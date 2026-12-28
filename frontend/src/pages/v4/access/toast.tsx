import { toast as v4Toast } from "@infisical/cipher/ui/sonner";
import type { ToastItem } from "@infisical/cipher/ui/toast-stack";
import { isAxiosError } from "axios";

const byTone = {
  ok: v4Toast.success,
  bad: v4Toast.error,
  neutral: v4Toast.info,
  loading: v4Toast.loading
};

export const toast = ({
  tone = "neutral",
  title,
  description,
  action,
  duration
}: Omit<ToastItem, "id" | "icon">) =>
  byTone[tone](title, { description, action, ...(duration === undefined ? {} : { duration }) });

export const dismissToast = (id: string | number) => v4Toast.dismiss(id);

export const saved = (title: string) => toast({ tone: "ok", title });

type ValidationIssue = { path?: (string | number)[]; message?: unknown };

export const serverErrorMessage = (error: unknown): string | undefined => {
  const serverMessage: unknown = isAxiosError(error) ? error.response?.data?.message : undefined;
  if (typeof serverMessage === "string" && serverMessage) return serverMessage;
  if (Array.isArray(serverMessage)) {
    const issues = serverMessage.flatMap(({ path, message }: ValidationIssue) => {
      if (typeof message !== "string") return [];
      return [path?.length ? `${path.join(".")}: ${message}` : message];
    });
    if (issues.length) return issues.join("; ");
  }
  return undefined;
};

export const loadFailureMessage = (error: unknown) =>
  serverErrorMessage(error) ?? "Try again in a moment.";

export const errorMessage = (error: unknown) =>
  serverErrorMessage(error) ?? (error instanceof Error ? error.message : undefined);

export const readableFailure =
  (fallback: string) =>
  (error: unknown): never => {
    throw new Error(errorMessage(error) ?? fallback);
  };

export const duplicateNameMessage = (error: unknown, name: string) => {
  if (!isAxiosError(error) || error.response?.status !== 400) return undefined;
  const message: unknown = error.response.data?.message;
  if (typeof message !== "string" || !message.includes("already exists")) return undefined;
  return message.includes(`"${name}"`) || message.includes(`'${name}'`) ? message : undefined;
};

export const warned = (title: string, description?: string) =>
  v4Toast.warning(title, { description });

export const failed = (title: string, error?: unknown, duration?: number) =>
  toast({ tone: "bad", title, description: errorMessage(error), duration });
