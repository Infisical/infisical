import { isAxiosError } from "axios";

export const jenkinsErrorMessage = (error: unknown, fallback: string) => {
  if (isAxiosError(error)) {
    const status = error.response?.status;

    if (status === 401) return "Jenkins rejected the username or API token";
    if (status === 403) return "the Jenkins user is missing a permission this action requires";
    if (status === 404) {
      return "Jenkins could not find the requested resource. Check the instance URL, including any context path such as /jenkins, and that the user has Job/Read and Credentials/View on the target";
    }
    if (status && status >= 300 && status < 400) {
      return "Jenkins redirected the request. Use the exact instance URL, with https and any context path such as /jenkins";
    }

    return error.message || fallback;
  }

  return error instanceof Error ? error.message : fallback;
};
