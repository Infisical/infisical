import { AxiosError } from "axios";

export const serviceNowRedirectHost = (error: unknown, instanceUrl: string) => {
  const location = error instanceof AxiosError ? (error.response?.headers?.location as unknown) : undefined;
  if (typeof location !== "string") return undefined;

  try {
    return new URL(location, instanceUrl).host;
  } catch {
    return undefined;
  }
};
