// Package models holds the PKI application, its attached certificate profiles and what an application
// role grants.
// Spec: backend/src/services/pki-application/ and
// backend/src/domains/certificates/cert-manager/ce/models/ (application roles).
//
// An application groups the certificates a team issues in the organization's Certificate Manager
// project. Its name is unique per project, so the service checks collisions against the store; the
// name and description formats are rules of the application itself and live here.
package models

import (
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	nameMaxLength        = 64
	descriptionMaxLength = 256
)

var namePattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// ValidateName is ApplicationNameSchema (slugSchema with field "Name") of the TS backend. field
// names the input in the refusal. The caller trims the name first, as the schema does.
func ValidateName(name, field string) error {
	switch {
	case len(name) < 1:
		return errutil.Invalid("Name field must be at least 1 lowercase character", field)
	case len(name) > nameMaxLength:
		return errutil.Invalid("Name field must be at most 64 lowercase characters", field)
	case !namePattern.MatchString(name):
		return errutil.Invalid("Name field can only contain lowercase letters, numbers, and hyphens", field)
	}
	return nil
}

// ValidateDescription refuses a description longer than the column allows.
func ValidateDescription(description *string, field string) error {
	if description != nil && len([]rune(*description)) > descriptionMaxLength {
		return errutil.Invalid("String must contain at most 256 character(s)", field)
	}
	return nil
}

// TrimName applies the schema's trim.
func TrimName(name string) string { return strings.TrimSpace(name) }

// Record is an application as stored.
type Record struct {
	ID          uuid.UUID
	ProjectID   string
	Name        string
	Description *string
	CreatedAt   time.Time
	UpdatedAt   time.Time
}

// Application is a named group of certificate profiles and members in a Certificate Manager project.
type Application struct {
	rec Record
}

// NewApplication validates the input and returns an application that has not been stored yet.
func NewApplication(projectID, name string, description *string) (*Application, error) {
	if err := ValidateName(name, "name"); err != nil {
		return nil, err
	}
	if err := ValidateDescription(description, "description"); err != nil {
		return nil, err
	}
	return &Application{rec: Record{ID: uuid.New(), ProjectID: projectID, Name: name, Description: description}}, nil
}

// RestoreApplication rebuilds an application from stored data without validating it. Only stores call it.
func RestoreApplication(rec Record) *Application { return &Application{rec: rec} }

func (a *Application) Record() Record    { return a.rec }
func (a *Application) ID() uuid.UUID     { return a.rec.ID }
func (a *Application) ProjectID() string { return a.rec.ProjectID }
func (a *Application) Name() string      { return a.rec.Name }

// BelongsTo reports whether the application is in the project. One in another project is reported as
// not found, so its existence does not leak.
func (a *Application) BelongsTo(projectID string) bool { return a.rec.ProjectID == projectID }

// IsRenamedBy reports whether name differs from the current name.
func (a *Application) IsRenamedBy(name string) bool { return name != a.rec.Name }

func (a *Application) Rename(name string) error {
	if err := ValidateName(name, "name"); err != nil {
		return err
	}
	a.rec.Name = name
	return nil
}

// Describe replaces the description; nil clears it.
func (a *Application) Describe(description *string) error {
	if err := ValidateDescription(description, "description"); err != nil {
		return err
	}
	a.rec.Description = description
	return nil
}

// ListItem is an application with the counts the list page shows.
type ListItem struct {
	Application      Record
	ProfileCount     int
	MemberCount      int
	CertificateCount int
}

// ListOrder is the column a list is sorted by; ties are broken by id in the same direction.
type ListOrder string

const (
	OrderByName             ListOrder = "name"
	OrderByProfileCount     ListOrder = "profileCount"
	OrderByMemberCount      ListOrder = "memberCount"
	OrderByCertificateCount ListOrder = "certificateCount"
	OrderByCreatedAt        ListOrder = "createdAt"
)

// OrderDirection is asc or desc.
type OrderDirection string

const (
	Ascending  OrderDirection = "asc"
	Descending OrderDirection = "desc"
)

// ListFilter narrows and pages an application list. A nil ApplicationIDs lists every application.
type ListFilter struct {
	Search         string
	Limit          int
	Offset         int
	OrderBy        ListOrder
	OrderDirection OrderDirection
	ApplicationIDs []uuid.UUID
}

// NotFoundByID is the refusal for an application that is missing or in another project.
func NotFoundByID(id uuid.UUID) error {
	return errutil.NotFound("Application with id '%s' not found.", id)
}

// NotFoundByName is the refusal for an application name the project does not have.
func NotFoundByName(name string) error {
	return errutil.NotFound("Application with name '%s' not found in this organization.", name)
}

// NameTaken is the refusal for a name another application of the project uses.
func NameTaken(name string) error {
	return errutil.BadRequest("An application with name '%s' already exists in this organization.", name)
}

// LimitMessage describes the per-organization application cap.
func LimitMessage(limitMax int) string {
	return "Your organization already has the maximum of " + itoa(limitMax) +
		" applications. Delete applications you no longer use before creating another."
}
