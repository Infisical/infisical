import { AxiosError } from "axios";

export const azureTokenErrorMessage = (error: AxiosError) =>
  `Failed to get access token: ${
    (error.response?.data as { error_description?: string } | undefined)?.error_description || "Unknown error"
  }`;
