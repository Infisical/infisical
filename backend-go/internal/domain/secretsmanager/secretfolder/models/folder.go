// Package models holds the secret folder and the rules about folder names and paths.
// Spec: backend/src/services/secret-folder/.
//
// A folder belongs to one environment and forms a tree under the environment's root folder (the
// one folder without a parent). A folder's path is never stored; it is the chain of names from the
// root, so path rules live on Tree, which is built from every folder of one environment.
package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// MaxDepth is how deeply folders may nest below the environment root.
const MaxDepth = 20

// ReservedReplicationPrefix names the hidden folders that secret replication writes into.
const ReservedReplicationPrefix = "__reserve_replication_"

// InvalidNameMessage is the message the API returns for a folder name with disallowed characters.
const InvalidNameMessage = "Invalid folder name. Only alphanumeric characters, dashes, and underscores are allowed."

// Record is a folder as stored. Stores build it from a row and pass it to Restore.
type Record struct {
	ID                 uuid.UUID
	Name               string
	Version            *int
	CreatedAt          time.Time
	UpdatedAt          time.Time
	EnvID              uuid.UUID
	ParentID           *uuid.UUID
	IsReserved         *bool
	Description        *string
	LastSecretModified *time.Time
}

// Folder groups secrets, imports and other folders within an environment.
type Folder struct {
	rec Record
}

// NewInput is what creating a folder needs.
type NewInput struct {
	Name        string
	EnvID       uuid.UUID
	ParentID    uuid.UUID
	Description *string
}

// New validates in and returns a folder that has not been stored yet.
func New(in NewInput) (*Folder, error) {
	if !ValidName(in.Name) {
		return nil, errutil.BadRequest(InvalidNameMessage)
	}
	version := 1
	reserved := false
	parent := in.ParentID
	return &Folder{rec: Record{
		ID: uuid.New(), Name: in.Name, Version: &version, EnvID: in.EnvID, ParentID: &parent,
		IsReserved: &reserved, Description: in.Description,
	}}, nil
}

// Restore rebuilds a folder from stored data without validating it. Only stores call it.
func Restore(rec Record) *Folder { return &Folder{rec: rec} }

// Record returns the folder as stores and handlers read it.
func (f *Folder) Record() Record { return f.rec }

func (f *Folder) ID() uuid.UUID    { return f.rec.ID }
func (f *Folder) Name() string     { return f.rec.Name }
func (f *Folder) EnvID() uuid.UUID { return f.rec.EnvID }

// ParentID is nil for the environment root.
func (f *Folder) ParentID() *uuid.UUID { return f.rec.ParentID }

// IsRoot reports whether f is its environment's root folder.
func (f *Folder) IsRoot() bool { return f.rec.ParentID == nil }

// IsReserved reports whether f is a hidden folder that replication manages.
func (f *Folder) IsReserved() bool { return f.rec.IsReserved != nil && *f.rec.IsReserved }

// Description is the folder's free-text description, nil when it has none.
func (f *Folder) Description() *string { return f.rec.Description }

// Rename changes the folder's name. The TS update path does not re-validate the name beyond the
// route schema, which already rejected anything New would.
func (f *Folder) Rename(name string) { f.rec.Name = name }

// Describe replaces the description; nil clears it.
func (f *Folder) Describe(description *string) { f.rec.Description = description }

// ModifiedSince reports whether a secret in f changed at or after t. A folder whose secrets
// were never modified is never reported.
func (f *Folder) ModifiedSince(t time.Time) bool {
	return f.rec.LastSecretModified != nil && !f.rec.LastSecretModified.Before(t)
}
