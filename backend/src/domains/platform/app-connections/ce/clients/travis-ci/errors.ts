import { AxiosError } from "axios";

export const travisCIErrorMessage = (error: AxiosError) =>
  error.response?.data ? JSON.stringify(error.response?.data) : error.message || "Unknown error";
