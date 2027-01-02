package models

import (
	"time"

	"github.com/google/uuid"
)

const personalSecretType = "personal"

// MaxRedactionDepth bounds how far a redaction follows replicated copies of a version.
const MaxRedactionDepth = 100

// Secret is the current state of a secret whose versions are read or redacted.
type Secret struct {
	ID       uuid.UUID
	FolderID uuid.UUID
	// ProjectID is the project of the secret's folder; nil when the folder is gone.
	ProjectID *string
	Type      string
	UserID    *uuid.UUID
	Key       string
	TagSlugs  []string
}

// BelongsToOtherUser reports a personal override the actor does not own.
func (s Secret) BelongsToOtherUser(actorID uuid.UUID) bool {
	return s.Type == personalSecretType && (s.UserID == nil || *s.UserID != actorID)
}

// VersionRecord is one row of secret_versions_v2.
type VersionRecord struct {
	SecretVersion
	FolderID                 uuid.UUID
	Type                     string
	UpdatedAt                time.Time
	UserActorID              *uuid.UUID
	IdentityActorID          *uuid.UUID
	ActorType                *string
	ParentVersionID          *uuid.UUID
	SecretValueBlindIndex    *string
	SecretValueOrgBlindIndex *string
	// ProjectID is the project of the version's secret, nil when its environment is being deleted.
	ProjectID *string
}

// UnmaskedFor reports a personal version the actor owns, whose value stays readable without value access.
func (v VersionRecord) UnmaskedFor(actorID uuid.UUID) bool {
	return v.Type == personalSecretType && v.UserID != nil && *v.UserID == actorID
}

// IsLatest reports whether latest is this version's number.
func (v VersionRecord) IsLatest(latest int) bool { return v.Version == latest }

// ListedVersion is a version with who wrote it.
type ListedVersion struct {
	VersionRecord
	UserActorName     *string
	IdentityActorName *string
	MembershipID      *uuid.UUID
	GroupID           *uuid.UUID
}

// ChildVersion is a replicated copy of a version.
type ChildVersion struct {
	ID         uuid.UUID
	IsRedacted bool
}

// Redaction replaces a version's value with an encrypted empty string.
type Redaction struct {
	EncryptedValue []byte
	At             time.Time
	ByUserID       uuid.UUID
}
