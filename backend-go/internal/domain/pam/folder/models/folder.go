// Package models holds the PAM folder: a named group of accounts in the org's PAM project, with its own
// members. Spec: backend/src/ee/services/pam-folder.
package models

import (
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// ResourceType is what the folder's alerts and approval scopes are keyed by.
const ResourceType = "pam.folder"

const maxDescriptionLength = 256

type Folder struct {
	ID          uuid.UUID
	ProjectID   string
	Name        string
	Description *string
	CreatedAt   time.Time
	UpdatedAt   time.Time
}

// Listed is a folder with the number of its accounts the caller's query counted.
type Listed struct {
	Folder
	AccountCount int
	// CallerAccess is set only when an org admin asked for every folder.
	CallerAccess *CallerAccess
}

type CallerAccess string

const (
	CallerAccessAdmin  CallerAccess = "admin"
	CallerAccessMember CallerAccess = "member"
	CallerAccessNone   CallerAccess = "none"
)

var namePattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// ValidateName is slugSchema({ field: "Name" }) of the TS route; it returns the trimmed name.
func ValidateName(name, path string) (string, error) {
	name = strings.TrimSpace(name)
	switch {
	case len(name) < 1:
		return "", errutil.Invalid("Name field must be at least 1 lowercase character", path)
	case len(name) > 64:
		return "", errutil.Invalid("Name field must be at most 64 lowercase characters", path)
	case !namePattern.MatchString(name):
		return "", errutil.Invalid("Name field can only contain lowercase letters, numbers, and hyphens", path)
	}
	return name, nil
}

// ValidateDescription trims a description and refuses one over 256 characters.
func ValidateDescription(description, path string) (string, error) {
	description = strings.TrimSpace(description)
	if len([]rune(description)) > maxDescriptionLength {
		return "", errutil.Invalid("String must contain at most 256 character(s)", path)
	}
	return description, nil
}

func AlreadyExists(name string) error {
	return errutil.BadRequest("A folder named \"%s\" already exists", name)
}

func NotFound(id uuid.UUID) error {
	return errutil.NotFound("Folder with ID '%s' not found", id)
}

// AssertInProject refuses a missing folder or one of another project with the same not-found error.
func AssertInProject(f *Folder, id uuid.UUID, projectID string) error {
	if f == nil || f.ProjectID != projectID {
		return NotFound(id)
	}
	return nil
}

// AssertDeletable refuses a folder that still holds accounts.
func (f *Folder) AssertDeletable(accountCount int) error {
	if accountCount > 0 {
		return errutil.BadRequest("Cannot delete folder \"%s\" because it contains %d account(s)", f.Name, accountCount)
	}
	return nil
}

// Update is a PATCH: nil leaves a field alone; ClearDescription sets it to null.
type Update struct {
	Name             *string
	Description      *string
	ClearDescription bool
}
