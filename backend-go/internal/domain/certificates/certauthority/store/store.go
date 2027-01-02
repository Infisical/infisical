// Package store persists certificate authorities and their certificates, keys, CRLs and
// cross-signed certificates.
package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var (
	// ErrDuplicateName is returned by Create when the project already has a CA with the name.
	ErrDuplicateName = errors.New("certauthority: duplicate CA name")
	// ErrReferencedByProfile is returned by DeleteUnprotected when a certificate profile uses the CA.
	ErrReferencedByProfile = errors.New("certauthority: CA is used by a certificate profile")
	// ErrReferenced is returned by DeleteUnprotected when another row references the CA.
	ErrReferenced = errors.New("certauthority: CA is referenced")
	// ErrSigningConfigExists is returned by CreateSigningConfig when the CA already has a signing config.
	ErrSigningConfigExists = errors.New("certauthority: CA already has a signing config")
)

// Store reads and writes CA rows. Lookups return (nil, nil) when the row is absent.
type Store interface {
	FindByID(ctx context.Context, from pgtx.ReadFrom, id uuid.UUID) (*models.CA, error)
	FindByName(ctx context.Context, projectID, name string) (*models.CA, error)
	// ListByProject lists a project's CAs, oldest first, optionally of one type.
	ListByProject(ctx context.Context, projectID string, caType *models.Type) ([]*models.CA, error)
	// CountInOrgTree counts the CAs of live projects in the org's tree (the org, its root and the
	// root's sub-orgs), or of the whole instance when orgID is nil; internalOnly counts internal CAs only.
	CountInOrgTree(ctx context.Context, orgID *uuid.UUID, internalOnly bool) (int, error)
	Create(ctx context.Context, ca *models.CA) (*models.CA, error)
	Save(ctx context.Context, ca *models.CA) (*models.CA, error)
	// LockProjectDeletes serializes CA deletes in a project until the transaction ends.
	LockProjectDeletes(ctx context.Context, projectID string) error
	// DeleteUnprotected deletes the CA unless it has delete protection, reporting whether it did.
	DeleteUnprotected(ctx context.Context, id uuid.UUID) (bool, error)

	CreateSecret(ctx context.Context, secret *models.Secret) (*models.Secret, error)
	FindSecret(ctx context.Context, from pgtx.ReadFrom, caID uuid.UUID) (*models.Secret, error)

	CreateCert(ctx context.Context, cert *models.Cert) (*models.Cert, error)
	FindCert(ctx context.Context, from pgtx.ReadFrom, id uuid.UUID) (*models.Cert, error)
	// ListCerts lists a CA's certificates by version, oldest first.
	ListCerts(ctx context.Context, caID uuid.UUID) ([]*models.Cert, error)

	CreateCrl(ctx context.Context, crl *models.Crl) (*models.Crl, error)
	FindCrl(ctx context.Context, from pgtx.ReadFrom, caID uuid.UUID) (*models.Crl, error)
	FindCrlByID(ctx context.Context, id uuid.UUID) (*models.Crl, error)
	// ReplaceCrl stores crl over the CA's CRL only while its number is still expectedNumber;
	// false means another writer got there first.
	ReplaceCrl(ctx context.Context, crl *models.Crl, expectedNumber int64) (bool, error)

	FindCrossSigned(ctx context.Context, caID uuid.UUID) (*models.CrossSignedCert, error)
	// SaveCrossSigned creates or replaces the CA's one cross-signed certificate.
	SaveCrossSigned(ctx context.Context, cert *models.CrossSignedCert) (*models.CrossSignedCert, error)
	// DeleteCrossSigned deletes the CA's cross-signed certificate and returns it, nil when there was none.
	DeleteCrossSigned(ctx context.Context, caID uuid.UUID) (*models.CrossSignedCert, error)
	// FindValidCrossSignedInHierarchy lists the cross-signed certificates of the CA and its ancestors
	// that are valid at now and whose key has one of fingerprints.
	FindValidCrossSignedInHierarchy(ctx context.Context, caID uuid.UUID, fingerprints []string, now time.Time) ([]*models.CrossSignedCert, error)
	// LockHierarchyAndFindUnexpiredCrossSigned locks the CA and its ancestors until the transaction ends
	// and lists their cross-signed certificates that have not expired at now.
	LockHierarchyAndFindUnexpiredCrossSigned(ctx context.Context, caID uuid.UUID, now time.Time) ([]models.CrossSignedInHierarchy, error)
	// LockCA locks the CA row until the transaction ends.
	LockCA(ctx context.Context, caID uuid.UUID) error
	// FindMaxSubCaDepth is how many CA levels sit below the CA, 0 when it has no sub-CA.
	FindMaxSubCaDepth(ctx context.Context, from pgtx.ReadFrom, caID uuid.UUID) (int, error)

	FindSigningConfig(ctx context.Context, from pgtx.ReadFrom, internalCaID uuid.UUID) (*models.SigningConfig, error)
	// CreateSigningConfig stores cfg; ErrSigningConfigExists when the CA already has one.
	CreateSigningConfig(ctx context.Context, cfg *models.SigningConfig) (*models.SigningConfig, error)
	// SaveSigningConfig stores the parent, app connection and destination of an existing config.
	SaveSigningConfig(ctx context.Context, cfg *models.SigningConfig) (*models.SigningConfig, error)
	DeleteSigningConfig(ctx context.Context, id uuid.UUID) error

	FindAutoRenewal(ctx context.Context, from pgtx.ReadFrom, internalCaID uuid.UUID) (*models.AutoRenewal, error)
	// SaveAutoRenewal stores the setting and last-renewal status of the internal CA.
	SaveAutoRenewal(ctx context.Context, internalCaID uuid.UUID, a *models.AutoRenewal) (*models.AutoRenewal, error)
}

// MaxCaHierarchyDepth bounds the recursive walks over the CA tree.
const MaxCaHierarchyDepth = 32
