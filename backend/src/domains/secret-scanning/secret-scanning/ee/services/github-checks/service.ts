import type { TQueueGitHubPullRequestEvent } from "../../models/providers/github/github-secret-scanning-types";

// Pull request checks. Runs in the worker.
export type TGitHubChecksService = {
  // Starts a check for a pull request, runs one again, or skips the findings a check failed on and runs it again.
  processEvent(event: TQueueGitHubPullRequestEvent): Promise<void>;
};
