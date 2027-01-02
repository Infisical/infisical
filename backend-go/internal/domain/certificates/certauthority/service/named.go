package service

import (
	"context"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// The deprecated /api/v1/pki/ca/internal routes address a CA by name within a project.

func (s *Service) findByName(ctx context.Context, projectID, name string) (*models.CA, error) {
	ca, err := s.deps.Store.FindByName(ctx, projectID, name)
	if err != nil {
		return nil, err
	}
	if ca == nil {
		return nil, errutil.NotFound("Could not find certificate authority with name \"%s\" in project \"%s\"", name, projectID)
	}
	return ca, nil
}

func internalByNameNotFound(projectID, name string) error {
	return errutil.NotFound("Internal certificate authority with name \"%s\" in project \"%s\" not found", name, projectID)
}

// FindInternalByName checks the project Read permission with the CA's name, then that it is internal.
func (s *Service) FindInternalByName(ctx context.Context, actor *auth.Identity, projectID, name string) (*View, error) {
	ca, err := s.findByName(ctx, projectID, name)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertCA(ctx, actor, ca.ProjectID(), ProjectActionRead, name); err != nil {
		return nil, err
	}
	if !ca.IsInternal() {
		return nil, internalByNameNotFound(projectID, name)
	}
	return s.view(ctx, ca, pgtx.Replica)
}

// UpdateInternalByName renames the CA or changes its status.
func (s *Service) UpdateInternalByName(ctx context.Context, actor *auth.Identity, projectID, name string, newName *string, status *models.Status) (*View, error) {
	ca, err := s.findByName(ctx, projectID, name)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Access.AssertCA(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), ActionEdit); err != nil {
		return nil, err
	}
	if !ca.IsInternal() {
		return nil, internalByNameNotFound(projectID, name)
	}
	updated, err := s.Update(ctx, actor, models.TypeInternal, ca.ID(), UpdateInput{Name: newName, Status: status})
	if err != nil {
		return nil, err
	}
	return updated.View, nil
}

// DeleteInternalByName deletes the CA with the generic route's checks.
func (s *Service) DeleteInternalByName(ctx context.Context, actor *auth.Identity, projectID, name string) (*View, error) {
	ca, err := s.findByName(ctx, projectID, name)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Access.AssertCA(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), ActionDelete); err != nil {
		return nil, err
	}
	if !ca.IsInternal() {
		return nil, errutil.BadRequest("Internal certificate authority cannot be deleted")
	}
	return s.Delete(ctx, actor, models.TypeInternal, ca.ID(), DeleteFromGenericRoute)
}

// listAllTypesOrder is the order the v2 list route concatenates CA types in.
var listAllTypesOrder = []models.Type{
	models.TypeInternal, models.TypeACME, models.TypeAzureADCS, models.TypeADCS, models.TypeAWSPCA, models.TypeDigiCert,
	models.TypeAWSACMPublicCA, models.TypeVenafiTPP, models.TypeGoDaddy, models.TypeGCPCAS, models.TypeZeroSSL,
}

// ListAllTypes is every CA of the project the actor may read, grouped by type in the v2 route's order.
func (s *Service) ListAllTypes(ctx context.Context, actor *auth.Identity, projectID string) ([]*View, error) {
	var out []*View
	for _, t := range listAllTypesOrder {
		views, err := s.List(ctx, actor, projectID, t)
		if err != nil {
			return nil, err
		}
		out = append(out, views...)
	}
	return out, nil
}
