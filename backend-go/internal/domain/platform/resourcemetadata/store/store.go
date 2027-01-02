// Package store persists resource metadata in the resource_metadata table.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/resourcemetadata/models"
)

// MaxSearchSecrets is how many secrets one metadata search considers.
const MaxSearchSecrets = 100

// SecretScope narrows a secret metadata search to part of a project.
type SecretScope struct {
	OrgID     uuid.UUID
	ProjectID string
	// TagSlugs keeps secrets carrying at least one of the tags; empty keeps all.
	TagSlugs []string
	// FolderIDs keeps secrets in exactly these folders. Nil means every non-reserved folder of
	// the project (of Environments, when set).
	FolderIDs []uuid.UUID
	// Environments keeps secrets of these environment slugs; nil keeps all.
	Environments []string
}

// SecretTag is a tag on a matched secret.
type SecretTag struct {
	ID   uuid.UUID
	Slug string
}

// SecretMatch is a shared secret with the metadata entries relevant to a search.
type SecretMatch struct {
	SecretID  uuid.UUID
	SecretKey string
	FolderID  uuid.UUID
	Tags      []SecretTag
	Metadata  []models.Entry
}

// Store reads and writes metadata. It never opens a transaction; pass a transaction's Conn to make
// several calls atomic.
type Store interface {
	// ListByOwner returns the owner's entries. Entries written together have no order among themselves.
	ListByOwner(ctx context.Context, owner models.Owner) ([]models.Entry, error)
	// Add appends entries to the owner's metadata.
	Add(ctx context.Context, orgID uuid.UUID, owner models.Owner, entries []models.Entry) error
	// DeleteByOwner removes all of the owner's metadata.
	DeleteByOwner(ctx context.Context, owner models.Owner) error

	// SearchSecrets returns up to MaxSearchSecrets secrets (in secret ID order) whose plaintext
	// metadata satisfies filters, each with the entries that equal any filter.
	SearchSecrets(ctx context.Context, scope SecretScope, combine models.Combine, filters []models.Pair) ([]SecretMatch, error)
	// SearchSecretsWithEncryptedValues returns up to MaxSearchSecrets secrets that have an
	// encrypted entry under one of the filter keys, each with all its entries under those keys.
	// The caller decrypts and decides whether they match.
	SearchSecretsWithEncryptedValues(ctx context.Context, scope SecretScope, filters []models.Pair) ([]SecretMatch, error)
}
