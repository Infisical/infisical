import { z } from "zod";

export const parseAlertEventPayload = <T extends z.ZodTypeAny>(
  schema: T,
  eventType: string,
  payload: unknown
): z.infer<T> => {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      `Unreadable '${eventType}' payload: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join(", ")}`
    );
  }
  return parsed.data as z.infer<T>;
};
