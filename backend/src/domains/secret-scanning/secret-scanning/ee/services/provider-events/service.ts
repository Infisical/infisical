import type {
  CheckRunRequestedActionEvent,
  CheckRunRerequestedEvent,
  CheckSuiteRerequestedEvent,
  PullRequestOpenedEvent,
  PullRequestReopenedEvent,
  PullRequestSynchronizeEvent,
  PushEvent
} from "@octokit/webhooks-types";

import type { TBitbucketPushEvent } from "../../models/providers/bitbucket/bitbucket-secret-scanning-types";
import type { TGitLabDataSourcePushEventPayload } from "../../models/providers/gitlab/gitlab-secret-scanning-types";
import type { TProviderEventJob } from "../helpers/scan-queue-types";

// `receivedSignature` and `bodyString` are what the push is verified with. They reach the scan's job with the rest.
export type TReceivedBitbucketPush = TBitbucketPushEvent & {
  dataSourceId: string;
  receivedSignature: string;
  bodyString: string;
};

export type TReceivedGitLabPush = {
  dataSourceId: string;
  token: string;
  payload: TGitLabDataSourcePushEventPayload;
};

export type TPullRequestCheckedEvent = PullRequestOpenedEvent | PullRequestSynchronizeEvent | PullRequestReopenedEvent;

// What the providers' webhooks deliver. An event for no data source, or that fails its token or signature check, is only
// logged. The router verifies GitHub's signature.
export type TProviderEventsService = {
  handleGitHubPush(payload: PushEvent): Promise<void>;
  handleGitHubInstallationDeleted(installationId: number): Promise<void>;
  // The events below only enqueue, so the webhook answers before any GitHub API call or scan is made.
  handleGitHubPullRequest(payload: TPullRequestCheckedEvent, deliveryId: string): Promise<void>;
  handleGitHubCheckRunRerequested(payload: CheckRunRerequestedEvent, deliveryId: string): Promise<void>;
  handleGitHubCheckSuiteRerequested(payload: CheckSuiteRerequestedEvent, deliveryId: string): Promise<void>;
  handleGitHubCheckRunRequestedAction(payload: CheckRunRequestedActionEvent, deliveryId: string): Promise<void>;

  handleGitLabPush(push: TReceivedGitLabPush): Promise<void>;
  handleBitbucketPush(push: TReceivedBitbucketPush): Promise<void>;

  // Runs an event the handlers above enqueued. Throws to have the queue retry.
  processQueuedEvent(job: TProviderEventJob): Promise<void>;
};
