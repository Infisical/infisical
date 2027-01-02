package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
)

// Store reads and writes certificates, their encrypted bodies and private keys. Lookups return
// (nil, nil) for a missing row.
type Store interface {
	Create(ctx context.Context, cert *models.Certificate) (*models.Certificate, error)
	CreateBody(ctx context.Context, certID uuid.UUID, body models.Body) error
	CreateSecret(ctx context.Context, certID uuid.UUID, encryptedPrivateKey []byte) error

	FindByID(ctx context.Context, id uuid.UUID) (*models.Certificate, error)
	// FindBySerialNumberInOrg returns the live certificate with this serial number in the org's
	// projects, else the most recently deleted one.
	FindBySerialNumberInOrg(ctx context.Context, orgID uuid.UUID, serialNumber string) (*models.Certificate, error)
	FindDetailsByID(ctx context.Context, id uuid.UUID) (*models.Details, error)
	FindDetailsBySerialNumberInOrg(ctx context.Context, orgID uuid.UUID, serialNumber string) (*models.Details, error)
	FindBody(ctx context.Context, certID uuid.UUID) (*models.Body, error)
	// FindEncryptedPrivateKey returns nil when the certificate has no stored private key.
	FindEncryptedPrivateKey(ctx context.Context, certID uuid.UUID) ([]byte, error)
	ListMetadata(ctx context.Context, certID uuid.UUID) ([]models.MetadataEntry, error)
	// FindLatestRenewalOf returns the newest live, unexpired, unrevoked certificate of the same order
	// created after cert, or nil.
	FindLatestRenewalOf(ctx context.Context, cert *models.Certificate) (*uuid.UUID, error)
	// FindRequester reads who asked for the certificate from the first request that produced it.
	FindRequester(ctx context.Context, certID uuid.UUID) (*models.Requester, error)
}
