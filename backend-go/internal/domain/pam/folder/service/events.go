package service

import "github.com/infisical/api/internal/domain/pam/folder/models"

type EventKind string

const (
	EventCreated        EventKind = "created"
	EventUpdated        EventKind = "updated"
	EventDeleted        EventKind = "deleted"
	EventOrgAdminAccess EventKind = "org-admin-access"
)

// Event is a folder change. Name and Description are what the request set (an update's audit log records the
// request, not the stored row); PreviousRole is the role an org admin's join replaced.
type Event struct {
	Kind         EventKind
	Folder       *models.Folder
	Name         *string
	Description  *string
	PreviousRole *string
}
