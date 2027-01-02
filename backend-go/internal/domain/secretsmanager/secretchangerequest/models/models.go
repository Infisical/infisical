// Package models holds the secret change request (legacy "secret approval request") types. A change request is an
// approval_requests row of type secret-change plus its secret_change_requests row.
package models

// Status is the approval_requests.status of a change request. Closed is stored as "close", as in TS.
type Status string

const (
	StatusOpen   Status = "open"
	StatusClosed Status = "close"
)

// Counts is the number of open and closed change requests an actor can see in a project.
type Counts struct {
	Open   int
	Closed int
}

// CountFilter selects the change requests to count. VisibleToUserID limits them to requests the user made or
// is an eligible approver of (directly or through a group); nil counts every request of the project.
type CountFilter struct {
	ProjectID       string
	PolicyID        *string
	VisibleToUserID *string
}
