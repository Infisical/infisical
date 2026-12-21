import { AxiosError } from "axios";

import { GithubTokenRespData } from "./client";

export function isGithubErrorResponse(data: GithubTokenRespData): data is GithubTokenRespData & {
  error: string;
  error_description: string;
  error_uri: string;
} {
  return "error" in data;
}

export const sanitizeGitHubAxiosError = (error: unknown) => {
  if (error instanceof AxiosError) {
    const data = error.response?.data as { error?: string; error_description?: string; message?: string } | undefined;

    return {
      status: error.response?.status,
      code: error.code,
      githubError: data?.error,
      githubErrorDescription: data?.error_description,
      githubMessage: data?.message,
      message: error.message
    };
  }

  return { message: error instanceof Error ? error.message : "Unknown error" };
};
