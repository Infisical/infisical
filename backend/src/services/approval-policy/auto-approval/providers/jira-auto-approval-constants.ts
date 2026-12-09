export const JIRA_SUBMITTED_TICKET_SUBJECT = "submitted-ticket";

export enum JiraTicketConstraint {
  AssignedToRequester = "assigned-to-requester",
  Approved = "approved",
  Status = "status",
  Project = "project",
  Type = "type",
  Label = "label",
  CreatedAfterChange = "created-after-change",
  CreatedBeforeChange = "created-before-change"
}
