export const APP_NOT_CONFIGURED_MESSAGE =
  "The GitHub IaC App is not configured on this instance. An instance admin sets the INF_APP_CONNECTION_GITHUB_IAC_APP_* environment variables, then restarts Infisical.";

export const describeGitHubFailure = (error: unknown, action: string) => {
  const status = (error as { status?: number })?.status;
  if (status === 401 || status === 403 || status === 404) {
    return `GitHub would not ${action} (${status}). Check that the Infisical IaC GitHub App is still installed and has access to the repository.`;
  }
  return `Could not ${action} on GitHub${status ? ` (status ${status})` : ""}.`;
};
