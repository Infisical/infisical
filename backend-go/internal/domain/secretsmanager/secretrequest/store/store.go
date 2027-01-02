// Package store defines persistence for secret requests and its Postgres implementation.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/models"
)

// Store is the persistence contract. Every implementation (Postgres, the in-memory fake) must pass
// secretrequesttest.RunStoreContract. Lookups return (nil, nil) when nothing matches.
//
// IDs are taken as strings because the TS routes accept any string: a malformed ID reaches Postgres and
// fails there, as it does in TS.
type Store interface {
	Create(ctx context.Context, req *models.Request) (*models.Request, error)
	// FindRequest returns a row of type request with its Requester set.
	FindRequest(ctx context.Context, id string) (*models.Request, error)
	// FindAny returns the secret_sharing row with this ID whatever its type, as the TS delete does.
	FindAny(ctx context.Context, id string) (*models.Request, error)
	// ListByOwner returns the owner's requests in the organization, newest first.
	ListByOwner(ctx context.Context, orgID string, owner models.Owner, offset, limit int) ([]*models.Request, error)
	CountByOwner(ctx context.Context, orgID string, owner models.Owner) (int, error)
	// SetValue stores the encrypted value on a request that has none and returns the updated row,
	// without Requester. It returns nil when the row is gone or another respondent set a value first.
	SetValue(ctx context.Context, id string, encryptedSecret []byte) (*models.Request, error)
	// ClearValue undoes SetValue when the value is still the one given.
	ClearValue(ctx context.Context, id string, encryptedSecret []byte) error
	Delete(ctx context.Context, id string) (*models.Request, error)
}
