// Package models holds the read shapes of a folder's commit history.
package models

import (
	"time"

	"github.com/google/uuid"
)

type Sort string

const (
	SortAsc  Sort = "asc"
	SortDesc Sort = "desc"
)

// ChangeType is the folder_commit_changes.changeType value.
type ChangeType string

const (
	ChangeAdd    ChangeType = "add"
	ChangeDelete ChangeType = "delete"
)

// ChangeCount is the number of changes of one kind a commit carries.
type ChangeCount struct {
	ChangeType  ChangeType
	IsUpdate    bool
	SecretCount int
	FolderCount int
	TotalCount  int
}

type Summary struct {
	SecretCount  int
	FolderCount  int
	AddedCount   int
	UpdatedCount int
	DeletedCount int
}

// Summarize counts a delete as deleted, an add that replaced an earlier version as updated and any other add as added.
func Summarize(counts []ChangeCount) Summary {
	var s Summary
	for _, c := range counts {
		s.SecretCount += c.SecretCount
		s.FolderCount += c.FolderCount
		switch {
		case c.ChangeType == ChangeDelete:
			s.DeletedCount += c.TotalCount
		case c.IsUpdate:
			s.UpdatedCount += c.TotalCount
		default:
			s.AddedCount += c.TotalCount
		}
	}
	return s
}

// Commit is one entry of a folder's history.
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
	ChangeCounts  []ChangeCount
}

type Author struct {
	ActorID   *string
	ActorType string
	Name      *string
}

type ListOptions struct {
	Offset    int
	Limit     int
	Search    string
	Sort      Sort
	ActorID   string
	ActorType string
}

type Page struct {
	Commits []Commit
	Total   int
	HasMore bool
}
