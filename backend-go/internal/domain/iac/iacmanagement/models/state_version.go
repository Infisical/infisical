package models

import (
	"time"

	"github.com/google/uuid"
)

// StateVersionRecord is the metadata of one stored state. The encrypted bytes travel beside it, never on it, so
// listing versions never loads them.
type StateVersionRecord struct {
	ID              string
	ProjectID       string
	StackID         string
	Version         int
	RunID           *string
	CreatedByUserID *string
	Checksum        string
	Lineage         string
	ResourceCount   int
	SizeBytes       int
	CreatedAt       time.Time
}

// NewStateVersionInput is what recording a state needs. PreviousVersion is read under the stack's lock, which is
// what keeps versions gapless and in write order.
type NewStateVersionInput struct {
	ProjectID       string
	StackID         string
	PreviousVersion int
	RunID           *string
	CreatedByUserID *string
	Checksum        string
	Lineage         string
	ResourceCount   int
	SizeBytes       int
	Now             time.Time
}

// NewStateVersion returns the next version of a stack's state.
func NewStateVersion(in NewStateVersionInput) StateVersionRecord {
	return StateVersionRecord{
		ID: uuid.NewString(), ProjectID: in.ProjectID, StackID: in.StackID, Version: in.PreviousVersion + 1,
		RunID: in.RunID, CreatedByUserID: in.CreatedByUserID, Checksum: in.Checksum, Lineage: in.Lineage,
		ResourceCount: in.ResourceCount, SizeBytes: in.SizeBytes, CreatedAt: in.Now,
	}
}

// AssertReplaceableBy refuses an import of the file that is already current, which would only add a duplicate version.
func (v *StateVersionRecord) AssertReplaceableBy(checksum string) error {
	if v != nil && v.Checksum == checksum {
		return stateConflict("This file is already the stack's current state")
	}
	return nil
}
