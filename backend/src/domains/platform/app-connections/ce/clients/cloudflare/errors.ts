import { AxiosError } from "axios";

export const cloudflareErrorMessage = (error: unknown) => {
  if (error instanceof AxiosError) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    return (error.response?.data?.errors?.[0]?.message as string) || error.message || "Unknown error";
  }

  // every Cloudflare failure is reported through here, so a non-HTTP error (a safeRequest rejection, a
  // programming error) must still say something diagnosable rather than collapsing to "Unknown error"
  if (error instanceof Error) return error.message || "Unknown error";

  return "Unknown error";
};
