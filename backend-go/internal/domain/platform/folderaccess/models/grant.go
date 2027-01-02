package models

import (
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
)

type Role string

const (
	List       Role = "list"
	Read       Role = "read"
	Edit       Role = "edit"
	Manage     Role = "manage"
	FullAccess Role = "full-access"
)

type Folder struct {
	ID                uuid.UUID
	Environment, Path string
	Reserved          bool
}

var folderPath = regexp.MustCompile(`^[a-zA-Z0-9_/-]+$`)

func CanonicalPath(path string) (string, error) {
	if !folderPath.MatchString(path) {
		return "", errutil.BadRequest("Invalid secret path. Only alphanumeric characters, dashes, and underscores are allowed.")
	}
	return "/" + strings.Join(strings.FieldsFunc(path, func(r rune) bool { return r == '/' }), "/"), nil
}
func Subtree(path string) string { return strings.TrimSuffix(path, "/") + "/**" }

type Window struct {
	Range      string
	Start, End time.Time
}

type GrantRecord struct {
	ID                   uuid.UUID
	Name, ProjectID      string
	Folder               Folder
	Holder               access.Actor
	Role                 Role
	Recursive            bool
	Window               *Window
	CreatedAt, UpdatedAt time.Time
}

type Grant struct{ record GrantRecord }

func RestoreGrant(r GrantRecord) *Grant { return &Grant{r} }
func (g Grant) Record() GrantRecord     { return g.record }
func (g Grant) Active(now time.Time) bool {
	return g.record.Window == nil || now.Before(g.record.Window.End)
}

func AssertFullAccessPermanent(role Role, temporary bool) error {
	if role == FullAccess && temporary {
		return errutil.BadRequest("Folder access with the 'full-access' role cannot be temporary. A full-access holder can grant folder access to others, and those grants would outlive the expiration. Grant 'full-access' permanently, or use the 'manage' role for temporary access.")
	}
	return nil
}

type Changes struct {
	Role         *Role
	Window       *Window
	ChangeWindow bool
	Recursive    *bool
}

func (g Grant) Change(c Changes) (*Grant, error) {
	r := g.record
	if c.Role != nil {
		r.Role = *c.Role
	}
	if c.ChangeWindow {
		r.Window = c.Window
	}
	if c.Recursive != nil {
		r.Recursive = *c.Recursive
	}
	if err := AssertFullAccessPermanent(r.Role, r.Window != nil); err != nil {
		return nil, err
	}
	return RestoreGrant(r), nil
}
