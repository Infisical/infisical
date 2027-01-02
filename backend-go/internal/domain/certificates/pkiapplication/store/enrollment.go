package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
)

// EnrollmentStore holds the enrollment methods configured for a profile within an application. Each method
// is a config row referenced from the attachment row.
type EnrollmentStore interface {
	// FindProfileLink returns the profile's attachment to the application, read on the primary: it guards
	// an enrollment change.
	FindProfileLink(ctx context.Context, applicationID, profileID uuid.UUID) (*models.Profile, error)
	// ProfileCAType returns the type of the certificate authority the profile issues from, internal when it
	// has none.
	ProfileCAType(ctx context.Context, profileID uuid.UUID) (models.CAType, error)
	// SetProfileEnrollment points the attachment's method column at a config, or clears it with nil.
	SetProfileEnrollment(ctx context.Context, linkID uuid.UUID, method string, configID *uuid.UUID) error
	// DeleteEnrollment deletes a method's config row.
	DeleteEnrollment(ctx context.Context, method string, configID uuid.UUID) error

	FindAPIEnrollment(ctx context.Context, id uuid.UUID) (*models.APIEnrollment, error)
	CreateAPIEnrollment(ctx context.Context, linkID uuid.UUID, e models.APIEnrollment) (uuid.UUID, error)
	UpdateAPIEnrollment(ctx context.Context, e models.APIEnrollment) error

	CreateESTEnrollment(ctx context.Context, linkID uuid.UUID, e models.ESTEnrollment) (uuid.UUID, error)
	UpdateESTEnrollment(ctx context.Context, e models.ESTEnrollment) error

	FindACMEEnrollment(ctx context.Context, id uuid.UUID) (*models.ACMEEnrollment, error)
	CreateACMEEnrollment(ctx context.Context, linkID uuid.UUID, e models.ACMEEnrollment) (uuid.UUID, error)
	// UpdateACMEEnrollment changes the verification flags, keeping the EAB secret.
	UpdateACMEEnrollment(ctx context.Context, e models.ACMEEnrollment) error
	SetACMEEabSecret(ctx context.Context, id uuid.UUID, encryptedEabSecret []byte) error

	FindSCEPEnrollment(ctx context.Context, id uuid.UUID) (*models.SCEPEnrollment, error)
	CreateSCEPEnrollment(ctx context.Context, linkID uuid.UUID, e models.SCEPEnrollment) (uuid.UUID, error)
	// UpdateSCEPEnrollment changes the settings, keeping the RA certificate and its key.
	UpdateSCEPEnrollment(ctx context.Context, e models.SCEPEnrollment) error
}
