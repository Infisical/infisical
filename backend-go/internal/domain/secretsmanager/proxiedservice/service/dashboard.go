package service

import (
	"context"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/models"
	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/store"
	"github.com/infisical/api/internal/platform/auth"
)

// DashboardQuery selects the services the secrets overview shows for one path across
// environments.
type DashboardQuery struct {
	ProjectID    string
	Environments []string
	SecretPath   string
	Search       string
}

// DashboardPage is a DashboardQuery with ordering and paging by distinct name.
type DashboardPage struct {
	DashboardQuery
	Descending bool
	Limit      int
	Offset     int
}

// DashboardService is a service as the secrets overview lists it.
type DashboardService struct {
	Service         *models.Service
	EnvironmentID   string
	EnvironmentName string
	SecretPath      string
	Credentials     []models.Credential
}

// readableFolders returns the folders at the path the actor may read proxied services in. Without
// the plan feature the overview shows no services rather than refusing.
func (s *Service) readableFolders(ctx context.Context, actor *auth.Identity, q DashboardQuery) ([]string, error) {
	if !s.deps.License.HasFeature(ctx, actor.OrgID.String(), licensemodels.FeatureSecretsBrokering) {
		return nil, nil
	}
	ability, err := s.deps.Permission.ProjectAbility(ctx, actor, q.ProjectID)
	if err != nil {
		return nil, err
	}
	secretPath := canonicalPath(q.SecretPath)
	var folderIDs []string
	for _, environment := range q.Environments {
		folderID, found, err := s.deps.Folders.FindByPath(ctx, q.ProjectID, environment, q.SecretPath)
		if err != nil {
			return nil, err
		}
		if found && ability.Can(ActionRead, environment, secretPath) {
			folderIDs = append(folderIDs, folderID)
		}
	}
	return folderIDs, nil
}

// DashboardCount counts the distinct names of the services the actor may read at the path.
func (s *Service) DashboardCount(ctx context.Context, actor *auth.Identity, q DashboardQuery) (int, error) {
	folderIDs, err := s.readableFolders(ctx, actor, q)
	if err != nil || len(folderIDs) == 0 {
		return 0, err
	}
	return s.deps.Store.CountNames(ctx, folderIDs, q.Search)
}

// DashboardList returns the services the actor may read at the path, with their credentials.
func (s *Service) DashboardList(ctx context.Context, actor *auth.Identity, p DashboardPage) ([]DashboardService, error) {
	folderIDs, err := s.readableFolders(ctx, actor, p.DashboardQuery)
	if err != nil || len(folderIDs) == 0 {
		return []DashboardService{}, err
	}
	entries, err := s.deps.Store.ListForDashboard(ctx, store.DashboardFilter{
		FolderIDs: folderIDs, Search: p.Search, Descending: p.Descending, Limit: p.Limit, Offset: p.Offset,
	})
	if err != nil {
		return nil, err
	}
	ids := make([]string, len(entries))
	for i, e := range entries {
		ids[i] = e.Service.ID()
	}
	credentials, err := s.deps.Store.ListCredentials(ctx, ids)
	if err != nil {
		return nil, err
	}
	secretPath := canonicalPath(p.SecretPath)
	services := make([]DashboardService, len(entries))
	for i, e := range entries {
		services[i] = DashboardService{
			Service: e.Service, EnvironmentID: e.EnvironmentID, EnvironmentName: e.EnvironmentName,
			SecretPath: secretPath, Credentials: []models.Credential{},
		}
		for _, c := range credentials {
			if c.ServiceID == e.Service.ID() {
				services[i].Credentials = append(services[i].Credentials, c)
			}
		}
	}
	return services, nil
}
