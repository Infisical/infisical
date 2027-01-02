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
	// DeletedFolderID is the folder a delete removed.
	DeletedFolderID *uuid.UUID
}

// CommitActor is who made a commit.
type CommitActor struct {
	Type string
	ID   string
}

// Commit is one entry in a folder's history.
type Commit struct {
	Actor    CommitActor
	Message  string
	FolderID uuid.UUID
	Changes  []Change
}
