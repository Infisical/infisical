// Package store persists HSM connectors in the hsm_connectors table.
package store

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/hsmconnector/models"
)

var (
	// ErrNameTaken is returned by Create when the project already has a connector with that name.
	ErrNameTaken = errors.New("hsm connector name is taken")
	// ErrInUse is returned by Delete when a certificate or certificate authority references the connector.
	ErrInUse = errors.New("hsm connector is in use")
)

type LinkedResourcesFilter struct {
	Offset int
	Limit  int
	// IncludeCertificateAuthorities is false when the caller may not read certificate authorities.
	IncludeCertificateAuthorities bool
}

// Store lookups return (nil, nil) when the row is absent.
type Store interface {
	Create(ctx context.Context, connector *models.Connector) (*models.Connector, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.Connector, error)
	// ListByProject returns the project's connectors, newest first.
	ListByProject(ctx context.Context, projectID string) ([]*models.Connector, error)
	// Save writes every mutable field and returns the stored connector, or nil when it no longer exists.
	Save(ctx context.Context, connector *models.Connector) (*models.Connector, error)
	Delete(ctx context.Context, id uuid.UUID) error

	// CountCertificates counts every certificate that references the connector, soft-deleted ones included.
	CountCertificates(ctx context.Context, id uuid.UUID) (int, error)
	CountCertificateAuthorities(ctx context.Context, id uuid.UUID) (int, error)
	// DetachDeletedCertificates clears the reference on soft-deleted certificates so the connector can go.
	DetachDeletedCertificates(ctx context.Context, id uuid.UUID) error
	ListLinkedResources(ctx context.Context, id uuid.UUID, filter LinkedResourcesFilter) (*models.LinkedResources, error)
}
