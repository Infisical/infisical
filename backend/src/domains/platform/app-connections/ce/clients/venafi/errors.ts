import { AxiosError } from "axios";

export const venafiErrorMessage = (error: AxiosError) =>
  (error.response?.data as { error?: string } | undefined)?.error || error.message || "Unknown error";
