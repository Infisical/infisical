package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// TemporaryModeRelative is the only temporary mode: access lasts a range from its start time.
const TemporaryModeRelative = "relative"

// PrivilegeRecord is a stored additional privilege. Holder is a user or an identity.
type PrivilegeRecord struct {
	ID          uuid.UUID
	Name        string
	Holder      Actor
	OrgID       *uuid.UUID
	ProjectID   string
	Permissions []byte

	IsTemporary    bool
	TemporaryMode  *string
	TemporaryRange *string
	StartsAt       *time.Time
	EndsAt         *time.Time

	// FolderID, Role and AppliesToSubfolders are set only on a folder grant.
	FolderID            *uuid.UUID
	Role                *string
	AppliesToSubfolders *bool
	// GrantID is the approval grant the privilege came from, if any.
	GrantID *uuid.UUID

	CreatedAt time.Time
	UpdatedAt time.Time
}

// Privilege is extra permissions on top of roles. A folder grant is a privilege on one secret folder
// that holds a folder role instead of rules.
type Privilege struct {
	record PrivilegeRecord
}

// TemporaryInput asks for time-bound access lasting Range ("1h", "7d") from StartsAt.
type TemporaryInput struct {
	IsTemporary bool
	Range       string
	StartsAt    *time.Time
}

type NewPrivilegeInput struct {
	ProjectID string
	Holder    Actor
	Name      string
	Rules     []casl.Rule
	Temporary TemporaryInput
}

const privilegeTemplateRefusal = "Template sanitization failed: Additional Privilege Create"

func packPrivilegeRules(rules []casl.Rule) ([]byte, error) {
	packed, err := casl.PackRules(rules)
	if err != nil {
		return nil, errutil.BadRequest(privilegeTemplateRefusal).WithErr(err)
	}
	if !casl.OnlyIdentityTemplates(string(packed)) {
		return nil, errutil.BadRequest(privilegeTemplateRefusal)
	}
	return packed, nil
}

func (r *PrivilegeRecord) setWindow(rangeText string, startsAt *time.Time) error {
	window, err := TemporaryWindow(rangeText, startsAt, "Temporary mode expects start time and range")
	if err != nil {
		return err
	}
	mode := TemporaryModeRelative
	r.IsTemporary, r.TemporaryMode, r.TemporaryRange = true, &mode, &window.Range
	r.StartsAt, r.EndsAt = &window.StartsAt, &window.EndsAt
	return nil
}

func NewPrivilege(in NewPrivilegeInput, now time.Time) (*Privilege, error) {
	permissions, err := packPrivilegeRules(in.Rules)
	if err != nil {
		return nil, err
	}
	record := PrivilegeRecord{
		ID: uuid.New(), Name: in.Name, Holder: in.Holder, ProjectID: in.ProjectID, Permissions: permissions,
		CreatedAt: now, UpdatedAt: now,
	}
	if in.Temporary.IsTemporary {
		if err := record.setWindow(in.Temporary.Range, in.Temporary.StartsAt); err != nil {
			return nil, err
		}
	}
	return &Privilege{record: record}, nil
}

// GrantPrivilegeInput is a privilege issued by an approval grant. PackedRules are stored as the
// request holds them and Window, when set, is the grant's own.
type GrantPrivilegeInput struct {
	ProjectID   string
	UserID      uuid.UUID
	GrantID     uuid.UUID
	Name        string
	PackedRules []byte
	Window      *Window
}

func IssuePrivilegeForGrant(in GrantPrivilegeInput, now time.Time) *Privilege {
	record := PrivilegeRecord{
		ID: uuid.New(), Name: in.Name, Holder: Actor{Kind: ActorUser, ID: in.UserID}, ProjectID: in.ProjectID,
		Permissions: in.PackedRules, GrantID: &in.GrantID, CreatedAt: now, UpdatedAt: now,
	}
	if in.Window != nil {
		mode := TemporaryModeRelative
		record.IsTemporary, record.TemporaryMode, record.TemporaryRange = true, &mode, &in.Window.Range
		record.StartsAt, record.EndsAt = &in.Window.StartsAt, &in.Window.EndsAt
	}
	return &Privilege{record: record}
}

func RestorePrivilege(record PrivilegeRecord) *Privilege { return &Privilege{record: record} }

func (p *Privilege) Record() PrivilegeRecord { return p.record }
func (p *Privilege) ID() uuid.UUID           { return p.record.ID }
func (p *Privilege) Name() string            { return p.record.Name }
func (p *Privilege) Holder() Actor           { return p.record.Holder }
func (p *Privilege) GrantID() *uuid.UUID     { return p.record.GrantID }
func (p *Privilege) IsFolderGrant() bool     { return p.record.FolderID != nil }

// FolderRole is empty for anything but a folder grant.
func (p *Privilege) FolderRole() string {
	if p.record.FolderID == nil || p.record.Role == nil {
		return ""
	}
	return *p.record.Role
}

func (p *Privilege) AppliesToSubfolders() bool {
	return p.record.FolderID != nil && p.record.AppliesToSubfolders != nil && *p.record.AppliesToSubfolders
}

func (p *Privilege) Rules() ([]casl.Rule, error) { return casl.UnpackRules(p.record.Permissions) }
func (p *Privilege) Grant() Grant                { return CustomGrant(p.record.Permissions) }

// PrivilegeChanges names what to change; nil fields stay as they are.
type PrivilegeChanges struct {
	Name *string
	// Rules replaces every rule when non-nil, even when empty.
	Rules       []casl.Rule
	IsTemporary *bool
	Range       *string
	StartsAt    *time.Time
}

// Change applies the changes. A temporary result gets its end time recomputed from the range and start
// it is given or already holds; going permanent leaves the old temporary columns as they were.
func (p *Privilege) Change(changes PrivilegeChanges) error {
	next := p.record
	if changes.Rules != nil {
		permissions, err := packPrivilegeRules(changes.Rules)
		if err != nil {
			return err
		}
		next.Permissions = permissions
	}
	if changes.Name != nil {
		next.Name = *changes.Name
	}
	if changes.IsTemporary != nil {
		next.IsTemporary = *changes.IsTemporary
	}
	if next.IsTemporary {
		rangeText, startsAt := "", next.StartsAt
		if next.TemporaryRange != nil {
			rangeText = *next.TemporaryRange
		}
		if changes.Range != nil {
			rangeText = *changes.Range
		}
		if changes.StartsAt != nil {
			startsAt = changes.StartsAt
		}
		if err := next.setWindow(rangeText, startsAt); err != nil {
			return err
		}
	}
	p.record = next
	return nil
}

func (p *Privilege) IsActive(now time.Time) bool {
	return RestoreTemporaryAccess(p.record.IsTemporary, p.record.EndsAt).IsActive(now)
}

// HasExpired matches the store's count, which leaves expired privileges out. A temporary privilege
// without an end time is inactive but not expired.
func (p *Privilege) HasExpired(now time.Time) bool {
	return p.record.IsTemporary && p.record.EndsAt != nil && !p.record.EndsAt.After(now)
}

// Held is the privilege as a grant check reads it.
func (p *Privilege) Held() HeldPrivilege {
	return RestoreHeldPrivilege(HeldPrivilegeRecord{
		ID: p.record.ID, Name: p.record.Name, Permissions: p.record.Permissions,
		IsTemporary: p.record.IsTemporary, TemporaryAccessEndTime: p.record.EndsAt,
	})
}
