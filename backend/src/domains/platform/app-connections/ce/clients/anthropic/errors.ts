import { isAxiosError } from "axios";

const ANTHROPIC_MAX_ERROR_DETAIL_LENGTH = 300;

export const anthropicErrorMessage = (error: unknown) => {
  if (!isAxiosError(error)) return "Couldn't reach Anthropic";

  if (error.code === "ETIMEDOUT" || (error.code === "ECONNABORTED" && error.message.includes("timeout"))) {
    return "Anthropic didn't respond in time";
  }
  if (error.code === "ERR_CANCELED") return "The request to Anthropic was cancelled";

  const status = error.response?.status;
  if (status === 401) return "Anthropic rejected the connection's API key";
  if (status === 403) return "The connection's Anthropic API key doesn't have permission for this";
  if (status === 429) return "Anthropic rate limited the request. Try again shortly";
  if (status === 529) return "Anthropic is overloaded. Try again shortly";

  const detail = (error.response?.data as { error?: { message?: unknown } } | undefined)?.error?.message;
  if (typeof detail === "string" && detail.trim()) return detail.slice(0, ANTHROPIC_MAX_ERROR_DETAIL_LENGTH);

  if (status) return `Anthropic responded with status ${status}`;
  return error.code ? `Couldn't reach Anthropic (${error.code})` : "Couldn't reach Anthropic";
};
