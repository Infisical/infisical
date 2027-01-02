// Package models holds folder commits: what a write to a folder changed, and the folder states those
// changes replay into. A commit lists the secret and folder versions it added or removed; the state of a
// folder at any commit is its nearest checkpoint with the later commits replayed on top.
package models

import (
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

// ChangeType is the folder_commit_changes.changeType value.
type ChangeType string

const (
	ChangeAdd    ChangeType = "add"
	ChangeDelete ChangeType = "delete"
)

// Change is one version a commit adds or removes. Exactly one of SecretVersionID and FolderVersionID is set.
type Change struct {
	Type            ChangeType
	IsUpdate        bool
	SecretVersionID *uuid.UUID
	FolderVersionID *uuid.UUID
	// DeletedFolderID names the folder a delete removed, so its own history records the deletion of its contents.
	DeletedFolderID *uuid.UUID
}

func AddSecret(versionID uuid.UUID, isUpdate bool) Change {
	return Change{Type: ChangeAdd, IsUpdate: isUpdate, SecretVersionID: &versionID}
}

func DeleteSecret(versionID uuid.UUID) Change {
	return Change{Type: ChangeDelete, SecretVersionID: &versionID}
}

func AddFolder(versionID uuid.UUID, isUpdate bool) Change {
	return Change{Type: ChangeAdd, IsUpdate: isUpdate, FolderVersionID: &versionID}
}

func DeleteFolder(versionID, folderID uuid.UUID) Change {
	return Change{Type: ChangeDelete, FolderVersionID: &versionID, DeletedFolderID: &folderID}
}

// IsSecretUpdate reports whether the change replaces an earlier version of a secret, the only kind of
// change that can turn out to change nothing.
func (c Change) IsSecretUpdate() bool {
	return c.Type == ChangeAdd && c.IsUpdate && c.SecretVersionID != nil
}

// Actor is who made a commit. Name is the user's username or the identity's name, empty when unknown.
type Actor struct {
	Type string
	ID   string
	Name string
}

// Commit is a folder_commits row. CommitID is the global, increasing commit number.
type Commit struct {
	ID            uuid.UUID
	CommitID      int64
	FolderID      uuid.UUID
	EnvID         uuid.UUID
	ActorType     string
	ActorMetadata []byte
	Message       *string
	CreatedAt     time.Time
	UpdatedAt     time.Time
}

// MaxNestedDepth bounds how deep a folder deletion records the deletion of its subfolders' contents.
const MaxNestedDepth = 20

// Message is the commit message: the caller's, trimmed, or a summary of the changes when it is blank.
// It is nil when there is nothing to summarize.
func Message(message string, changes []Change) *string {
	if m := strings.TrimSpace(message); m != "" {
		return &m
	}
	return DefaultMessage(changes)
}

// DefaultMessage summarizes changes as, for example, "Created 2 secrets and 1 folder, deleted 1 secret".
func DefaultMessage(changes []Change) *string {
	type counts struct{ secrets, folders int }
	var created, updated, deleted counts
	for _, c := range changes {
		var bucket *counts
		switch {
		case c.Type == ChangeDelete:
			bucket = &deleted
		case c.IsUpdate:
			bucket = &updated
		default:
			bucket = &created
		}
		switch {
		case c.FolderVersionID != nil:
			bucket.folders++
		case c.SecretVersionID != nil:
			bucket.secrets++
		}
	}
	var segments []string
	for _, action := range []struct {
		verb string
		counts
	}{{"created", created}, {"updated", updated}, {"deleted", deleted}} {
		var resources []string
		if action.secrets > 0 {
			resources = append(resources, pluralize(action.secrets, "secret"))
		}
		if action.folders > 0 {
			resources = append(resources, pluralize(action.folders, "folder"))
		}
		if len(resources) > 0 {
			segments = append(segments, action.verb+" "+strings.Join(resources, " and "))
		}
	}
	if len(segments) == 0 {
		return nil
	}
	summary := strings.Join(segments, ", ")
	summary = strings.ToUpper(summary[:1]) + summary[1:]
	return &summary
}

func pluralize(n int, resource string) string {
	if n == 1 {
		return fmt.Sprintf("%d %s", n, resource)
	}
	return fmt.Sprintf("%d %ss", n, resource)
}
