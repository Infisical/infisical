import { AxiosError } from "axios";

export const dnsMadeEasyErrorMessage = (error: AxiosError) =>
  (error.response?.data as { error?: string[] } | undefined)?.error?.[0] || error.message || "Unknown error";
