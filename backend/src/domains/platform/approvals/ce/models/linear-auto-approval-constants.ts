export const LINEAR_SUBMITTED_ISSUE_SUBJECT = "submitted-issue";

export enum LinearIssueConstraint {
  AssignedToRequester = "assigned-to-requester",
  Status = "status",
  Team = "team",
  Label = "label",
  StatusSetBy = "status-set-by",
  CreatedAfterChange = "created-after-change",
  CreatedBeforeChange = "created-before-change"
}
