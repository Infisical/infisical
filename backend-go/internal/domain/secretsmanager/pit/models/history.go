package models

import (
	"time"

	"github.com/google/uuid"
)

// SecretChange names the secret version a commit change adds or removes.
type SecretChange struct {
	SecretID uuid.UUID
	Key      string
	Version  int
}

// FolderChange names the folder version a commit change adds or removes.
type FolderChange struct {
	FolderID uuid.UUID
	Name     string
	Version  int
}

// CommitChange is one change of a commit with the commit's author, message and time. Exactly one of Secret
// and Folder is set.
type CommitChange struct {
	ID              uuid.UUID
	FolderCommitID  uuid.UUID
	ChangeType      ChangeType
	IsUpdate        bool
	CommitCreatedAt time.Time
	UpdatedAt       time.Time
	ActorType       string
	ActorMetadata   []byte
	Message         *string
	FolderID        uuid.UUID
	SecretVersionID *uuid.UUID
	FolderVersionID *uuid.UUID
	Secret          *SecretChange
	Folder          *FolderChange
}

// ComparedVersions are the versions a change is shown with: the one it wrote and, for an update, the one before it.
func ComparedVersions(version int, isUpdate bool) []int {
	if isUpdate {
		return []int{version, version - 1}
	}
	return []int{version}
}

type FolderVersion struct {
	Version     *int
	Name        string
	Description *string
}

// SecretVersion is one secret_versions_v2 row, still encrypted, with its tag slugs.
type SecretVersion struct {
	ID                    uuid.UUID
	SecretID              uuid.UUID
	Version               int
	Key                   string
	EncryptedValue        []byte
	EncryptedComment      []byte
	SkipMultilineEncoding *bool
	Metadata              []byte
	UserID                *uuid.UUID
	IsRedacted            bool
	RedactedAt            *time.Time
	RedactedByUserID      *uuid.UUID
	ReminderNote          *string
	ReminderRepeatDays    *int
	TagSlugs              []string
	CreatedAt             time.Time
}

// VisibleTo reports whether the actor may see the version: a personal override is only ever shown to its owner.
func (v SecretVersion) VisibleTo(actorID uuid.UUID) bool {
	return v.UserID == nil || *v.UserID == actorID
}
