import { isAxiosError } from "axios";

export const portainerErrorMessage = (error: unknown, fallback: string) => {
  if (isAxiosError(error)) {
    const body = error.response?.data as { message?: string; details?: string } | undefined;
    const detail = [body?.message, body?.details].filter(Boolean).join(": ");

    if (error.response?.status === 401) return "Portainer rejected the API token";
    if (error.response?.status === 403) {
      return `the API token's user is not allowed to perform this action in Portainer${detail ? ` (${detail})` : ""}`;
    }
    if (detail) return detail;

    return error.message || fallback;
  }

  return error instanceof Error ? error.message : fallback;
};
