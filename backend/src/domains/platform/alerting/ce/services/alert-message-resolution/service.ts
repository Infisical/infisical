// Edits the Slack messages alerts posted about targets once those targets close (a request approved, denied,
// expired). Returns the targets whose messages could not be updated, for AlertMessageUpdateFailedEventV1.
export type TAlertMessageResolutionService = {
  resolveMessages(input: {
    orgId: string;
    projectId?: string | null;
    resourceType: string;
    targetIds: string[];
  }): Promise<string[]>;
};
