package models

import "github.com/google/uuid"

// ChangeType is what a commit did to one resource.
type ChangeType string

const (
	ChangeAdd    ChangeType = "add"
	ChangeDelete ChangeType = "delete"
)

// Change records one folder version a commit added or removed.
type Change struct {
	Type            ChangeType
	FolderVersionID uuid.UUID
	IsUpdate        bool
}

// CommitActor is who made a commit, as stored in folder_commits.actorMetadata.
type CommitActor struct {
	Type string
	ID   string
	// Name is the user's username or the identity's name, empty when unknown.
	Name string
}

// Commit is one entry in a folder's history (folder_commits plus its folder_commit_changes).
type Commit struct {
	Actor    CommitActor
	Message  string
	FolderID uuid.UUID
	EnvID    uuid.UUID
	Changes  []Change
}
