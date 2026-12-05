// Edits the Slack messages alerts posted about targets once those targets close (a request approved, denied,
// expired). Returns why each message it could not update failed; the caller retries through AlertMessageUpdateFailedEventV1.
export type TAlertMessageResolutionService = {
  resolveMessages(input: {
    orgId: string;
    projectId?: string | null;
    resourceType: string;
    targetIds: string[];
  }): Promise<string[]>;
};
