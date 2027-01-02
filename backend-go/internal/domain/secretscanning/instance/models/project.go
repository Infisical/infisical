// Package models describes an organization's Secret Scanning projects.
//
// An organization has one active Secret Scanning project: the newest one. Organizations from before the
// one-project limit can have several, so every lookup takes the newest.
package models

import (
	"time"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/crypto/nanoid"
)

const (
	// ProjectName is the name every Secret Scanning project is created with.
	ProjectName = "Secret Scanning"
	// ProjectVersion and PITVersionLimit match the values createProject uses for new projects.
	ProjectVersion  = 3
	PITVersionLimit = 10
)

// Project is a Secret Scanning project as the instance routes show it.
type Project struct {
	ID        string
	OrgID     string
	Name      string
	Slug      string
	CreatedAt time.Time
}

// NewProjectSlug returns the slug of a project created on first access.
func NewProjectSlug() string {
	return accesscontrol.Slugify("secret-scanning-" + nanoid.AlphaNumeric(4))
}

// ActorKind is the kind of principal an org admin membership belongs to.
type ActorKind string

const (
	ActorUser     ActorKind = "user"
	ActorIdentity ActorKind = "identity"
	ActorGroup    ActorKind = "group"
)

// AdminActor is a principal holding the permanent org admin role; it becomes an admin of a project the
// resolver creates.
type AdminActor struct {
	Kind ActorKind
	ID   string
}

// InstanceState is the organization's active project and every Secret Scanning project it has, newest first.
type InstanceState struct {
	ActiveProjectID *string
	Projects        []Project
}

// NewInstanceState derives the active project from a newest-first list.
func NewInstanceState(projects []Project) InstanceState {
	state := InstanceState{Projects: projects}
	if len(projects) > 0 {
		state.ActiveProjectID = &projects[0].ID
	}
	return state
}

// IsMultiInstance reports whether the organization predates the one-project limit.
func (s InstanceState) IsMultiInstance() bool { return len(s.Projects) > 1 }

// ActiveProjectCookiePrefix names the cookie holding the project a user last opened in the UI, one per org.
const ActiveProjectCookiePrefix = "infisical-ss-active-project-"

// ActiveProjectCookieName is the cookie the UI sets for the organization.
func ActiveProjectCookieName(orgID string) string { return ActiveProjectCookiePrefix + orgID }
