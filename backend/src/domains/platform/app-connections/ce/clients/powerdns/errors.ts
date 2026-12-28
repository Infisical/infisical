import { isAxiosError } from "axios";

export const powerDnsErrorMessage = (error: unknown, fallback: string) => {
  if (isAxiosError(error)) {
    const body = error.response?.data as { error?: string } | string | undefined;

    if (error.response?.status === 401) return "PowerDNS rejected the API key";
    if (error.response?.status === 404) {
      return "PowerDNS returned 404. Verify the API URL and Server ID, and that the PowerDNS API is enabled";
    }
    if (typeof body === "object" && typeof body?.error === "string") return body.error;

    return error.message || fallback;
  }

  return error instanceof Error ? error.message : fallback;
};
