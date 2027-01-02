package service

import (
	"context"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/domain/certificates/externalca/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// The name-addressed methods back the deprecated /api/v1/pki/ca/<type> routes. Unlike the ID-addressed
// methods they trust the project the caller names, which the route has already checked belongs to the
// actor's organization.

func (s *Service) findByName(ctx context.Context, projectID, name string, primary bool) (*store.NameMatch, error) {
	match, err := s.deps.Store.FindByName(ctx, projectID, name, primary)
	if err != nil {
		return nil, err
	}
	if match == nil {
		return nil, errutil.NotFound("Could not find certificate authority with name \"%s\" in project \"%s\"", name, projectID)
	}
	return match, nil
}

// loadNamed loads the external CA behind a name match, refusing an internal CA or one of another type.
func (s *Service) loadNamed(ctx context.Context, match *store.NameMatch, typ models.Type, projectID, name string, primary bool) (*models.CertificateAuthority, error) {
	notOfType := errutil.NotFound("Could not find external certificate authority with name \"%s\" in project \"%s\" and type \"%s\"", name, projectID, typ)
	if !match.External {
		return nil, notOfType
	}
	ca, err := s.deps.Store.FindByID(ctx, match.ID, primary)
	if err != nil {
		return nil, err
	}
	if ca == nil || !ca.IsOfType(typ) {
		return nil, notOfType
	}
	return ca, nil
}

// GetByName returns the project's CA of the type holding the name.
func (s *Service) GetByName(ctx context.Context, actor *auth.Identity, typ models.Type, projectID, name string) (*models.CertificateAuthority, error) {
	match, err := s.findByName(ctx, projectID, name, false)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertCA(ctx, actor, projectID, ProjectActionRead, name); err != nil {
		return nil, err
	}
	ca, err := s.loadNamed(ctx, match, typ, projectID, name, false)
	if err != nil {
		return nil, err
	}
	if err := ca.CheckComplete(); err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	return ca, nil
}

// UpdateByName applies changes to the CA holding the name. in.ID is ignored.
func (s *Service) UpdateByName(ctx context.Context, actor *auth.Identity, projectID, name string, in *UpdateInput) (*models.CertificateAuthority, error) {
	match, err := s.findByName(ctx, projectID, name, true)
	if err != nil {
		return nil, err
	}
	if err := s.assertResourceByID(ctx, actor, projectID, match.ID, name, ResourceActionEdit); err != nil {
		return nil, err
	}
	ca, err := s.loadNamed(ctx, match, in.Type, projectID, name, true)
	if err != nil {
		return nil, err
	}
	return s.update(ctx, actor, ca, in)
}

// DeleteByName removes the CA holding the name.
func (s *Service) DeleteByName(ctx context.Context, actor *auth.Identity, typ models.Type, projectID, name string) (*models.CertificateAuthority, error) {
	match, err := s.findByName(ctx, projectID, name, true)
	if err != nil {
		return nil, err
	}
	if err := s.assertResourceByID(ctx, actor, projectID, match.ID, name, ResourceActionDelete); err != nil {
		return nil, err
	}
	if !match.External {
		return nil, externalCannotBeDeleted()
	}
	ca, err := s.deps.Store.FindByID(ctx, match.ID, true)
	if err != nil {
		return nil, err
	}
	if ca == nil || !ca.IsOfType(typ) {
		return nil, externalCannotBeDeleted()
	}
	return s.delete(ctx, actor, ca)
}
