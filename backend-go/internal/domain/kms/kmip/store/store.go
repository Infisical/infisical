// Package store persists KMIP clients, the certificates issued to them, and each organization's
// certificate authorities and server certificates.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmip/models"
)

// ClientChanges replaces a client's editable fields. Name and Permissions are always sent by the
// API; a nil Description leaves the stored one.
type ClientChanges struct {
	Name        string
	Description *string
	Permissions []models.Permission
}

// Store reads and writes the kmip_* tables. Lookups return (nil, nil) when nothing matches.
type Store interface {
	CreateClient(ctx context.Context, client *models.Client) (*models.Client, error)
	FindClient(ctx context.Context, id uuid.UUID) (*models.Client, error)
	// FindClientInProject also returns the organization that owns the project.
	FindClientInProject(ctx context.Context, projectID string, id uuid.UUID) (*models.ClientInOrg, error)
	ListClients(ctx context.Context, query models.ClientListQuery) ([]*models.Client, int, error)
	UpdateClient(ctx context.Context, id uuid.UUID, changes ClientChanges) (*models.Client, error)
	DeleteClient(ctx context.Context, id uuid.UUID) (*models.Client, error)

	CreateClientCertificate(ctx context.Context, certificate *models.ClientCertificate) error
	// FindClientCertificateBySerials returns a certificate stored under any of the serial spellings.
	FindClientCertificateBySerials(ctx context.Context, serialNumbers []string) (*models.ClientCertificate, error)

	// LockOrgInit serializes the creation of an organization's certificate authorities. It needs a transaction.
	LockOrgInit(ctx context.Context, orgID uuid.UUID) error
	FindOrgConfig(ctx context.Context, orgID uuid.UUID) (*models.OrgConfig, error)
	CreateOrgConfig(ctx context.Context, config *models.OrgConfig) (*models.OrgConfig, error)

	CreateServerCertificate(ctx context.Context, certificate *models.ServerCertificate) error
	FindServerCertificateBySerials(ctx context.Context, orgID uuid.UUID, serialNumbers []string) (*models.ServerCertificate, error)
}
