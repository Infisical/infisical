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
	// FindOriginatingEnrollmentType is the enrollment type of the first request that produced the
	// certificate, or nil.
	FindOriginatingEnrollmentType(ctx context.Context, certID uuid.UUID) (*string, error)
	// CanRenewFromCsr reports whether renewal can reuse the key pair from a CSR Infisical holds.
	CanRenewFromCsr(ctx context.Context, certID uuid.UUID) (bool, error)

	// Search returns one page of a project's certificates; Count counts every match.
	Search(ctx context.Context, q SearchQuery) ([]*models.Details, error)
	Count(ctx context.Context, q SearchQuery) (int, error)

	// FindByIDForShare reads a certificate and holds a share lock on it until the transaction ends.
	FindByIDForShare(ctx context.Context, id uuid.UUID) (*models.Certificate, error)
	SetRenewBeforeDays(ctx context.Context, id uuid.UUID, days *int) error
	ReplaceMetadata(ctx context.Context, certID, orgID uuid.UUID, entries []models.MetadataEntry) error

	// LockSerialNumber holds a lock on the serial number until the transaction ends.
	LockSerialNumber(ctx context.Context, serialNumber string) error
	FindByIDForUpdate(ctx context.Context, id uuid.UUID) (*models.Certificate, error)
	IsUsedBySigner(ctx context.Context, certID uuid.UUID) (bool, error)
	// SoftDelete marks a live certificate deleted and removes its key material; it returns nil for a missing or
	// already deleted certificate, and the IDs of the PKI syncs that hold it.
	SoftDelete(ctx context.Context, id uuid.UUID, change models.Change) (*models.Certificate, []uuid.UUID, error)

	// CountLiveInApplication counts the Application's certificates that count toward its quota.
	CountLiveInApplication(ctx context.Context, projectID string, applicationID uuid.UUID) (int, error)
	AssignApplication(ctx context.Context, id, applicationID uuid.UUID) (*models.Certificate, error)
}
