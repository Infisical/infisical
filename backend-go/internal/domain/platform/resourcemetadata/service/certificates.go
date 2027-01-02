package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/resourcemetadata/models"
	"github.com/infisical/api/internal/domain/platform/resourcemetadata/store"
)

// The functions below move metadata between certificates and certificate requests. They take the
// caller's store so they run inside the transaction that issues or renews the certificate.

// plaintext drops ciphertext: a copy carries only plaintext values, an encrypted entry becomes "".
func plaintext(entries []models.Entry) []models.Entry {
	copied := make([]models.Entry, len(entries))
	for i, entry := range entries {
		copied[i] = models.Entry{Key: entry.Key, Value: entry.Value}
	}
	return copied
}

// Copy gives each target a copy of the source's metadata. It writes nothing when the source has none.
func Copy(ctx context.Context, s store.Store, orgID uuid.UUID, source models.Owner, targets ...models.Owner) error {
	entries, err := s.ListByOwner(ctx, source)
	if err != nil || len(entries) == 0 {
		return err
	}
	for _, target := range targets {
		if err := s.Add(ctx, orgID, target, plaintext(entries)); err != nil {
			return err
		}
	}
	return nil
}

// InheritFromReplacedCertificate gives a renewed certificate the labels of the certificate it
// replaces, except under keys its own request already set.
func InheritFromReplacedCertificate(ctx context.Context, s store.Store, orgID, replacedID, renewedID uuid.UUID) error {
	own, err := s.ListByOwner(ctx, models.Certificate(renewedID))
	if err != nil {
		return err
	}
	replaced, err := s.ListByOwner(ctx, models.Certificate(replacedID))
	if err != nil {
		return err
	}
	return s.Add(ctx, orgID, models.Certificate(renewedID), plaintext(models.InheritMissing(own, replaced)))
}
