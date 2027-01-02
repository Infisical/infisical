package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// CertificateTemplate is a legacy certificate template issued from a CA, as listed under the CA.
type CertificateTemplate struct {
	ID                     uuid.UUID
	CaID                   uuid.UUID
	PkiCollectionID        *uuid.UUID
	Name                   string
	CommonName             string
	SubjectAlternativeName string
	TTL                    string
	CreatedAt              time.Time
	UpdatedAt              time.Time
	KeyUsages              []string
	ExtendedKeyUsages      []string
}

// Templates lists the legacy certificate templates of a CA.
type Templates interface {
	ListByCA(ctx context.Context, caID uuid.UUID) ([]CertificateTemplate, error)
}

// ListTemplates returns the CA's certificate templates the actor may read. Like TS, reading the list needs
// only project membership; each template is filtered by its own read permission.
func (s *Service) ListTemplates(ctx context.Context, actor *auth.Identity, caID uuid.UUID) (*models.CA, []CertificateTemplate, error) {
	ca, err := s.deps.Store.FindByID(ctx, pgtx.Replica, caID)
	if err != nil {
		return nil, nil, err
	}
	if ca == nil {
		return nil, nil, caNotFound(caID)
	}
	if err := s.assertInActorOrg(ctx, actor, ca); err != nil {
		return nil, nil, err
	}
	if !ca.IsInternal() {
		return nil, nil, caTypeMismatch(caID, ca.Type())
	}
	readable, err := s.deps.Permission.ReadableTemplates(ctx, actor, ca.ProjectID())
	if err != nil {
		return nil, nil, err
	}
	all, err := s.deps.Templates.ListByCA(ctx, caID)
	if err != nil {
		return nil, nil, err
	}
	visible := make([]CertificateTemplate, 0, len(all))
	for _, t := range all {
		if readable(t.Name) {
			visible = append(visible, t)
		}
	}
	return ca, visible, nil
}
