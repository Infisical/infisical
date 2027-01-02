// Package models holds the project and its rules.
// Spec: backend/src/domains/platform/projects/ce/models/project.ts.
//
// A project is the container every product builds on. Its deletion state lives on the row: a
// deleted project keeps deleteAfter set, and keeps its slug only while it can still be restored.
package models

import (
	"time"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/crypto/nanoid"
	"github.com/infisical/api/internal/platform/errutil"
)

// Type is the product a project belongs to.
type Type string

const (
	TypeSecretManager      Type = "secret-manager"
	TypeCertificateManager Type = "cert-manager"
	TypeKMS                Type = "kms"
	TypeSecretScanning     Type = "secret-scanning"
	TypePAM                Type = "pam"
	TypeAgentVault         Type = "agent-vault"
	TypeIacManagement      Type = "infra-management"
)

const (
	// VersionV3 is the version every new project gets.
	VersionV3 = 3
	// SoftDeleteGraceDays is how long a deleted project can be restored.
	SoftDeleteGraceDays = 14
	softDeleteGrace     = SoftDeleteGraceDays * 24 * time.Hour

	defaultPitVersionLimit = 10
	defaultMembershipRole  = "member"
)

// Record is a project as stored. Stores build it from a row and pass it to Restore.
type Record struct {
	ID                                          string
	Name                                        string
	Slug                                        string
	OrgID                                       uuid.UUID
	Type                                        Type
	CreatedAt                                   time.Time
	UpdatedAt                                   time.Time
	Version                                     int
	PitVersionLimit                             int
	EnforceCapitalization                       bool
	SecretSharing                               bool
	ShowSnapshotsLegacy                         bool
	SecretBlindIndexEnabled                     bool
	IsLegacyAdditionalPrivilegesEnabled         bool
	IsAgentVaultOriginal                        bool
	AutoCapitalization                          *bool
	UpgradeStatus                               *string
	KmsCertificateKeyID                         *uuid.UUID
	AuditLogsRetentionDays                      *int
	KmsSecretManagerKeyID                       *uuid.UUID
	KmsSecretManagerEncryptedDataKey            []byte
	Description                                 *string
	HasDeleteProtection                         *bool
	DefaultProduct                              *string
	SecretDetectionIgnoreValues                 []string
	EnforceEncryptedSecretManagerSecretMetadata *bool
	DefaultMembershipRole                       string
	DeleteAfter                                 *time.Time
	SoftDeletedAt                               *time.Time
	DeletedByActorType                          *string
	DeletedByActorID                            *uuid.UUID
}

// Project is a project row together with the rules that read it.
type Project struct {
	rec        Record
	chosenSlug bool
}

// NewInput is what creating a project needs. An empty Slug derives one from the name with a
// random suffix, so two projects can share a name.
type NewInput struct {
	OrgID                 uuid.UUID
	Name                  string
	Description           *string
	Slug                  string
	Type                  Type
	KmsSecretManagerKeyID *uuid.UUID
	HasDeleteProtection   *bool
}

// New returns a project that has not been stored yet.
func New(in NewInput, now time.Time) *Project {
	slug := in.Slug
	if slug == "" {
		slug = accesscontrol.Slugify(in.Name + "-" + nanoid.AlphaNumeric(4))
	}
	return &Project{
		rec: Record{
			ID: uuid.NewString(), Name: in.Name, Slug: slug, OrgID: in.OrgID, Type: in.Type,
			CreatedAt: now, UpdatedAt: now, Version: VersionV3, PitVersionLimit: defaultPitVersionLimit,
			SecretSharing: true, SecretBlindIndexEnabled: true,
			KmsSecretManagerKeyID: in.KmsSecretManagerKeyID, Description: in.Description,
			HasDeleteProtection: in.HasDeleteProtection, DefaultMembershipRole: defaultMembershipRole,
		},
		chosenSlug: in.Slug != "",
	}
}

// Restore rebuilds a project from stored data without validating it. Only stores call it.
func Restore(rec Record) *Project { return &Project{rec: rec} }

// Record returns the project as stores and handlers read it.
func (p *Project) Record() Record { return p.rec }

func (p *Project) ID() string       { return p.rec.ID }
func (p *Project) Name() string     { return p.rec.Name }
func (p *Project) Slug() string     { return p.rec.Slug }
func (p *Project) OrgID() uuid.UUID { return p.rec.OrgID }
func (p *Project) Type() Type       { return p.rec.Type }
func (p *Project) Version() int     { return p.rec.Version }

// HasChosenSlug reports whether the caller picked the slug of a new project.
func (p *Project) HasChosenSlug() bool { return p.chosenSlug }

// AllowsAdditionalPrivileges reports whether the project still uses the legacy privilege system.
func (p *Project) AllowsAdditionalPrivileges() bool { return p.rec.IsLegacyAdditionalPrivilegesEnabled }

// EnforcesEncryptedSecretMetadata reports whether secret metadata must be stored encrypted.
func (p *Project) EnforcesEncryptedSecretMetadata() bool {
	return p.rec.EnforceEncryptedSecretManagerSecretMetadata != nil && *p.rec.EnforceEncryptedSecretManagerSecretMetadata
}

// DeleteAfter is nil for a live project.
func (p *Project) DeleteAfter() *time.Time { return p.rec.DeleteAfter }

// AssertUsableBy refuses another organization's project and, when wantType is not empty, a
// project of another type.
func (p *Project) AssertUsableBy(orgID uuid.UUID, wantType Type) error {
	if p.rec.OrgID != orgID {
		return errutil.Forbidden("This project does not belong to your selected organization.").WithName("PermissionDenied")
	}
	if wantType != "" && wantType != p.rec.Type {
		return errutil.BadRequest("The project is of type %s. Operations of type %s are not allowed.", p.rec.Type, wantType)
	}
	return nil
}

// AssertDeletable refuses a project with delete protection.
func (p *Project) AssertDeletable() error {
	if p.rec.HasDeleteProtection != nil && *p.rec.HasDeleteProtection {
		return errutil.Forbidden("Project delete protection is enabled").WithName("PermissionDenied")
	}
	return nil
}

// AssertDeletedInOrg refuses a project that is live or belongs to another organization.
func (p *Project) AssertDeletedInOrg(orgID uuid.UUID) error {
	if p.rec.OrgID != orgID || p.rec.DeleteAfter == nil {
		return DeletedNotFound(p.rec.ID)
	}
	return nil
}

// AssertRestorable refuses a project whose grace period is over.
func (p *Project) AssertRestorable(now time.Time) error {
	if p.rec.DeleteAfter == nil || !p.rec.DeleteAfter.After(now) {
		return GracePeriodElapsed()
	}
	return nil
}

// DeletedBy names who deleted a project.
type DeletedBy struct {
	Type string
	ID   uuid.UUID
}

// SoftDelete marks the project deleted. With a grace period it stays restorable and keeps its
// slug; otherwise the cleanup worker purges it on its next run and the slug is released now.
func (p *Project) SoftDelete(hardDelete, gracePeriod bool, by DeletedBy, now time.Time) (hasGracePeriod bool) {
	hasGracePeriod = !hardDelete && gracePeriod
	deleteAfter := now
	if hasGracePeriod {
		deleteAfter = now.Add(softDeleteGrace)
	}
	p.rec.DeleteAfter = &deleteAfter
	p.rec.SoftDeletedAt = &now
	p.rec.DeletedByActorType = &by.Type
	p.rec.DeletedByActorID = &by.ID
	if !hasGracePeriod {
		p.rec.Slug = releasedSlug()
	}
	return hasGracePeriod
}

// Expire ends the grace period of a deleted project and releases its slug.
func (p *Project) Expire(now time.Time) {
	p.rec.DeleteAfter = &now
	p.rec.Slug = releasedSlug()
}

// releasedSlug is a slug no project will ask for, so a deleted project stops holding its own.
func releasedSlug() string { return "del-" + nanoid.AlphaNumeric(20) }

// AssertSlugFree refuses a slug a deleted project still holds. holderDeleteAfter is the
// deleteAfter of the row holding the slug, nil when the holder is live or there is none.
func AssertSlugFree(slug string, holderDeleteAfter *time.Time, now time.Time) error {
	if holderDeleteAfter == nil {
		return nil
	}
	if holderDeleteAfter.After(now) {
		return errutil.BadRequest("Project slug '%s' is held by a pending-deletion project. Permanently delete that project first, then retry.", slug)
	}
	return errutil.BadRequest("Project slug '%s' is held by a project that is being permanently deleted. Try again in a few minutes.", slug)
}

// DeletedNotFound is the refusal for a project that is not in the deleted state.
func DeletedNotFound(projectID string) *errutil.Error {
	return errutil.NotFound("Deleted project with ID '%s' not found", projectID)
}

// GracePeriodElapsed is the refusal for restoring a project too late.
func GracePeriodElapsed() *errutil.Error {
	return errutil.BadRequest("Cannot restore project: its deletion grace period has already elapsed.")
}
