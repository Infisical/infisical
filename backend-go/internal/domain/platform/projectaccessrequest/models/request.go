// Package models holds a user's request to join a project they are not a member of.
package models

import (
	"strings"
	"time"

	"github.com/google/uuid"

	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/errutil"
)

type Status string

const StatusPending Status = "pending"

// Request is one requester's standing request for a project; asking again replaces it.
type Request struct {
	projectID       string
	requesterUserID uuid.UUID
	status          Status
	comment         *string
	createdAt       time.Time
}

type Record struct {
	ProjectID       string
	RequesterUserID uuid.UUID
	Status          Status
	Comment         *string
	CreatedAt       time.Time
}

type NewInput struct {
	ProjectID       string
	ProjectType     projectmodels.Type
	RequesterUserID uuid.UUID
	Comment         string
}

// NewPending refuses a Secrets Management request without a justification.
func NewPending(in NewInput, now time.Time) (*Request, error) {
	comment := strings.TrimSpace(in.Comment)
	if in.ProjectType == projectmodels.TypeSecretManager && comment == "" {
		return nil, errutil.BadRequest("A justification is required when requesting access to a Secrets Management project.")
	}
	r := &Request{projectID: in.ProjectID, requesterUserID: in.RequesterUserID, status: StatusPending, createdAt: now}
	if comment != "" {
		r.comment = &comment
	}
	return r, nil
}

func Restore(rec Record) *Request {
	return &Request{
		projectID: rec.ProjectID, requesterUserID: rec.RequesterUserID, status: rec.Status,
		comment: rec.Comment, createdAt: rec.CreatedAt,
	}
}

func (r *Request) Record() Record {
	return Record{
		ProjectID: r.projectID, RequesterUserID: r.requesterUserID, Status: r.status,
		Comment: r.comment, CreatedAt: r.createdAt,
	}
}

// Pending is a requester's open request as listed back to them.
type Pending struct {
	ProjectID string
	CreatedAt time.Time
}
