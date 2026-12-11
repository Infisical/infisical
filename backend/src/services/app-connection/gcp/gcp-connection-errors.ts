export type TGoogleApiError = {
  error?: {
    status?: string;
    message?: string;
    errors?: { reason?: string }[];
    details?: { "@type"?: string; reason?: string }[];
  };
};

const GOOGLE_API_MESSAGE_MAX_LENGTH = 500;

const isBulleted = (line: string) => line.startsWith("* ") || line.startsWith("- ");

// Google splits a message over bulleted lines, sometimes with the two characters backslash and n rather than a line
// break. Every surface shows an error as plain text, so the lines are folded into one with Google's words unchanged.
export const describeGoogleApiMessage = (message: string) => {
  const folded = message
    .split("\\n")
    .flatMap((part) => part.split("\n"))
    .map((line) => {
      const start = line.trimStart();
      const text = (isBulleted(start) ? start.slice(2) : start).trim();
      return text.endsWith(".") ? text.slice(0, -1) : text;
    })
    .filter(Boolean)
    .reduce((joined, line) => (joined ? `${joined}${joined.endsWith(":") ? " " : "; "}${line}` : line), "");

  return folded.length > GOOGLE_API_MESSAGE_MAX_LENGTH
    ? `${folded.slice(0, GOOGLE_API_MESSAGE_MAX_LENGTH)}...`
    : folded;
};

export const isGcpServiceDisabledError = (body: TGoogleApiError | undefined, message: string) =>
  Boolean(body?.error?.details?.some((detail) => detail.reason === "SERVICE_DISABLED")) ||
  Boolean(body?.error?.errors?.some((err) => err.reason === "accessNotConfigured")) ||
  message.includes("has not been used in project");
