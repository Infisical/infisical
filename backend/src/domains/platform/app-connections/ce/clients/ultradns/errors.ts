import { isAxiosError } from "axios";

const TWO_FACTOR_ERROR_FRAGMENT = "two factor mobile authentication";

export const ultraDnsErrorMessage = (error: unknown) => {
  if (isAxiosError(error)) {
    const data = error.response?.data as
      | { errorMessage?: string; error_description?: string }
      | { errorMessage?: string }[]
      | undefined;
    const apiMessage = Array.isArray(data) ? data[0]?.errorMessage : (data?.errorMessage ?? data?.error_description);
    if (apiMessage?.toLowerCase().includes(TWO_FACTOR_ERROR_FRAGMENT)) {
      return "This UltraDNS user has Two Factor Mobile Authentication enabled, and UltraDNS blocks API access for those users. Turn it off for this user in the UltraDNS Portal, or connect with a different user.";
    }
    return apiMessage || error.message || "Unknown error";
  }
  return error instanceof Error ? error.message : "Unknown error";
};
