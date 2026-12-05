// Edits the Slack messages alerts posted about targets once those targets close (a request approved, denied,
// expired).
export type TAlertMessageResolutionService = {
  resolveMessages(input: {
    orgId: string;
    projectId?: string | null;
    resourceType: string;
    targetIds: string[];
  }): Promise<void>;
};
