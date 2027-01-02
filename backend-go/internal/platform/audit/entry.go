package auditlog

import (
	"encoding/json"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

// Entry is one audit log as it sits in the buffer. Build it with NewEntry.
type Entry struct {
	id            string
	orgID         string
	projectID     string
	projectName   string
	actor         Actor
	event         Event
	ipAddress     string
	userAgent     string
	userAgentType string
	createdAt     time.Time
	expiresAt     time.Time
}

// NewEntryInput is what an entry is made of. Empty strings are unset fields.
type NewEntryInput struct {
	ID            string
	OrgID         string
	ProjectID     string
	ProjectName   string
	Actor         Actor
	Event         Event
	IPAddress     string
	UserAgent     string
	UserAgentType string
	CreatedAt     time.Time
	Policy        Policy
}

// NewEntry returns nil when the policy drops the event, and an error when there is no organization
// to record it under.
func NewEntry(in *NewEntryInput) (*Entry, error) {
	if in.OrgID == "" {
		return nil, errutil.BadRequest(
			"Audit log for event '%s' has no organization. Record it in an organization's context.", in.Event.Type,
		)
	}
	if !in.Policy.Keeps(in.Event.Type) {
		return nil, nil
	}
	return &Entry{
		id: in.ID, orgID: in.OrgID, projectID: in.ProjectID, projectName: in.ProjectName,
		actor: in.Actor, event: in.Event,
		ipAddress: in.IPAddress, userAgent: in.UserAgent, userAgentType: in.UserAgentType,
		createdAt: in.CreatedAt, expiresAt: in.Policy.ExpiresAt(in.CreatedAt),
	}, nil
}

func (e *Entry) EventType() EventType { return e.event.Type }
func (e *Entry) ActorType() ActorType { return e.actor.Type }

// isoMillis is JavaScript's Date.toISOString format, which the TypeScript drain parses.
const isoMillis = "2006-01-02T15:04:05.000Z"

// MarshalJSON writes the buffered entry's JSON. Pods of the TypeScript backend read it during a
// rolling deploy: fields may be added, never renamed or removed.
func (e *Entry) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		ID            string `json:"id"`
		OrgID         string `json:"orgId"`
		ProjectID     string `json:"projectId,omitempty"`
		ProjectName   string `json:"projectName,omitempty"`
		Actor         Actor  `json:"actor"`
		Event         Event  `json:"event"`
		IPAddress     string `json:"ipAddress,omitempty"`
		UserAgent     string `json:"userAgent,omitempty"`
		UserAgentType string `json:"userAgentType,omitempty"`
		CreatedAt     string `json:"createdAt"`
		ExpiresAt     string `json:"expiresAt"`
	}{
		ID: e.id, OrgID: e.orgID, ProjectID: e.projectID, ProjectName: e.projectName,
		Actor: e.actor, Event: e.event,
		IPAddress: e.ipAddress, UserAgent: e.userAgent, UserAgentType: e.userAgentType,
		CreatedAt: e.createdAt.UTC().Format(isoMillis), ExpiresAt: e.expiresAt.UTC().Format(isoMillis),
	})
}
