package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// View is a CA as the generic routes show it: internal CAs carry their key source, external CAs the
// provider's configuration object.
type View struct {
	CA                    *models.CA
	KeySource             models.KeySource
	ExternalConfiguration any
}

// GetInternal is the legacy /pki/ca/{caId} read, checked against the CA's resource permissions.
func (s *Service) GetInternal(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.CA, error) {
	return s.loadInternal(ctx, actor, pgtx.Replica, id, ActionRead)
}

func (s *Service) view(ctx context.Context, ca *models.CA, from pgtx.ReadFrom) (*View, error) {
	if !ca.IsInternal() {
		p, err := s.deps.Providers.provider(ca.Type())
		if err != nil {
			return nil, err
		}
		cfg, err := p.Configuration(ctx, ca)
		if err != nil {
			return nil, err
		}
		return &View{CA: ca, ExternalConfiguration: cfg}, nil
	}
	secret, err := s.deps.Store.FindSecret(ctx, from, ca.ID())
	if err != nil {
		return nil, err
	}
	v := &View{CA: ca, KeySource: models.KeySourceInfisical}
	if secret != nil && secret.KeySource != "" {
		v.KeySource = secret.KeySource
	}
	return v, nil
}

// Find is GET /cert-manager/ca/{type}/{id}: the project Read permission with the CA's name, then the
// type must match the route.
func (s *Service) Find(ctx context.Context, actor *auth.Identity, caType models.Type, id uuid.UUID) (*View, error) {
	ca, err := s.deps.Store.FindByID(ctx, pgtx.Replica, id)
	if err != nil {
		return nil, err
	}
	if ca == nil {
		return nil, caNotFound(id)
	}
	if err := s.assertInActorOrg(ctx, actor, ca); err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertCA(ctx, actor, ca.ProjectID(), ProjectActionRead, ca.Name()); err != nil {
		return nil, err
	}
	if ca.Type() != caType {
		return nil, caTypeMismatch(id, caType)
	}
	return s.view(ctx, ca, pgtx.Replica)
}

// List is a project's CAs of one type that the actor's permission conditions let it read.
func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string, caType models.Type) ([]*View, error) {
	readable, err := s.deps.Permission.ReadableCAs(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	cas, err := s.deps.Store.ListByProject(ctx, projectID, &caType)
	if err != nil {
		return nil, err
	}
	views := make([]*View, 0, len(cas))
	for _, ca := range cas {
		if !readable(ca.Name()) {
			continue
		}
		v, err := s.view(ctx, ca, pgtx.Replica)
		if err != nil {
			return nil, err
		}
		views = append(views, v)
	}
	return views, nil
}

// Usage is how many CAs count against one plan cap; Limit is nil when the plan sets none.
type Usage struct {
	Used  int
	Limit *int
}

type Quota struct {
	CertificateAuthorities         Usage
	InternalCertificateAuthorities Usage
}

func (s *Service) Quota(ctx context.Context, actor *auth.Identity, projectID string) (*Quota, error) {
	if err := s.deps.Permission.AssertCA(ctx, actor, projectID, ProjectActionRead, ""); err != nil {
		return nil, err
	}
	plan, orgID, err := s.plan(ctx, projectID)
	if err != nil {
		return nil, err
	}
	var countOrg *uuid.UUID
	if !s.deps.Licenses.InstanceWidePkiQuota() {
		countOrg = &orgID
	}
	total, err := s.deps.Store.CountInOrgTree(ctx, countOrg, false)
	if err != nil {
		return nil, err
	}
	internal, err := s.deps.Store.CountInOrgTree(ctx, countOrg, true)
	if err != nil {
		return nil, err
	}
	return &Quota{
		CertificateAuthorities:         Usage{Used: total, Limit: plan.Limit(licensemodels.LimitCertificateAuthorities)},
		InternalCertificateAuthorities: Usage{Used: internal, Limit: plan.Limit(licensemodels.LimitInternalCertificateAuthorities)},
	}, nil
}
