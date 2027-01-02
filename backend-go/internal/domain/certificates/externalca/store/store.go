// Package store persists external certificate authorities.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
)

// Store reads and writes external CAs and the rows that hang off them. Lookups return (nil, nil)
// when the row is absent.
type Store interface {
	FindByID(ctx context.Context, id uuid.UUID, primary bool) (*models.CertificateAuthority, error)
	ListByProject(ctx context.Context, projectID string, typ models.Type) ([]*models.CertificateAuthority, error)
	// FindByName finds the CA of any type, internal included, holding the name in the project; nil when none does.
	FindByName(ctx context.Context, projectID, name string, primary bool) (*NameMatch, error)
	// Create inserts both rows. A duplicate name in the project returns ErrDuplicateName.
	Create(ctx context.Context, ca *models.CertificateAuthority) error
	// Update writes the shared row and the external configuration. A duplicate name returns ErrDuplicateName.
	Update(ctx context.Context, ca *models.CertificateAuthority) error
	// DeleteUnprotected deletes the CA unless delete protection is on, reporting whether it did.
	DeleteUnprotected(ctx context.Context, id uuid.UUID) (bool, error)
	// LockProjectDeletes serializes CA deletes in a project for the rest of the transaction.
	LockProjectDeletes(ctx context.Context, projectID string) error
	// ProfileNamesUsing lists the slugs of the certificate profiles that issue from the CA.
	ProfileNamesUsing(ctx context.Context, caID uuid.UUID) ([]string, error)
	// CountCAs counts every CA (all types) of live projects in the org tree; a nil org counts the instance.
	CountCAs(ctx context.Context, orgID *uuid.UUID) (int, error)
	// GrantAdmin makes the actor an Admin of the CA (skipped when it already holds a grant).
	GrantAdmin(ctx context.Context, grant Grant) error
	// DeleteGrants removes every grant on the CA.
	DeleteGrants(ctx context.Context, orgID uuid.UUID, projectID string, caID uuid.UUID) error
	// ListCAAlertsForUpdate locks the project's CA alerts for the rest of the transaction and returns them.
	ListCAAlertsForUpdate(ctx context.Context, projectID string) ([]models.CAAlert, error)
	// LiveCAIDs returns which of ids are CAs (of any type) still in the project.
	LiveCAIDs(ctx context.Context, projectID string, ids []uuid.UUID) ([]uuid.UUID, error)
	// DeleteAlerts removes the alerts and their channels.
	DeleteAlerts(ctx context.Context, ids []uuid.UUID) error
}

// NameMatch identifies the CA holding a name; External is false for an internal CA.
type NameMatch struct {
	ID       uuid.UUID
	External bool
}

// Grant is a resource membership on a CA; exactly one of UserID and IdentityID is set.
type Grant struct {
	OrgID      uuid.UUID
	ProjectID  string
	CAID       uuid.UUID
	UserID     *uuid.UUID
	IdentityID *uuid.UUID
}

// ErrDuplicateName reports a CA name already taken in the project.
var ErrDuplicateName = duplicateNameError{}

type duplicateNameError struct{}

func (duplicateNameError) Error() string { return "certificate authority name already exists" }

// ReferencedError reports a delete refused by a foreign key; ByProfile is set when a certificate profile holds it.
type ReferencedError struct{ ByProfile bool }

func (e *ReferencedError) Error() string { return "certificate authority is referenced" }
