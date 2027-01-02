package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/store"
	"github.com/infisical/api/internal/platform/auth"
)

// SecretImport is an import into an environment a policy governs, from the same project.
type SecretImport struct {
	ID                    string
	FolderID              string
	EnvID                 uuid.UUID
	EnvironmentSlug       string
	EnvironmentName       string
	SourceEnvironmentSlug string
	SourceEnvironmentName string
	SourceSecretPath      string
	IsReplication         bool
}

// CoveredImport is a SecretImport whose folder the policy governs.
type CoveredImport struct {
	SecretImport
	SecretPath string
}

type Imports interface {
	// FindSameProjectByEnvIDs lists live, unreserved imports into envIDs from the same project; a nil isReplication keeps both kinds.
	FindSameProjectByEnvIDs(ctx context.Context, envIDs []uuid.UUID, isReplication *bool) ([]SecretImport, error)
	// FolderPaths maps each of the project's folders among folderIDs to its secret path.
	FolderPaths(ctx context.Context, projectID string, folderIDs []string) (map[string]string, error)
}

// ListImports returns the imports into folders the policy governs that the actor may read.
func (s *Service) ListImports(ctx context.Context, actor *auth.Identity, policyID string, isReplication *bool) ([]CoveredImport, error) {
	policy, err := s.findInOrg(ctx, actor, policyID)
	if err != nil {
		return nil, err
	}
	checker, err := s.deps.Permissions.Resolve(ctx, actor, policy.ProjectID())
	if err != nil {
		return nil, err
	}
	if err := checker.Assert(ActionRead); err != nil {
		return nil, err
	}
	envs := policy.Environments()
	envIDs := make([]uuid.UUID, len(envs))
	for i, env := range envs {
		envIDs[i] = env.ID
	}
	imports, err := s.deps.Imports.FindSameProjectByEnvIDs(ctx, envIDs, isReplication)
	if err != nil || len(imports) == 0 {
		return []CoveredImport{}, err
	}
	folderIDs := make([]string, 0, len(imports))
	for _, imp := range imports {
		folderIDs = append(folderIDs, imp.FolderID)
	}
	paths, err := s.deps.Imports.FolderPaths(ctx, policy.ProjectID(), unique(folderIDs))
	if err != nil {
		return nil, err
	}
	out := []CoveredImport{}
	for _, env := range envs {
		envPolicies, err := s.deps.Policies.Find(ctx, store.Filter{EnvID: &env.ID})
		if err != nil {
			return nil, err
		}
		for _, imp := range imports {
			folderPath, ok := paths[imp.FolderID]
			if imp.EnvID != env.ID || !ok {
				continue
			}
			if governing := models.ResolveForPath(envPolicies, folderPath); governing == nil || governing.ID() != policy.ID() {
				continue
			}
			if !checker.CanReadSecretImports(env.Slug, folderPath) {
				continue
			}
			out = append(out, CoveredImport{SecretImport: imp, SecretPath: folderPath})
		}
	}
	return out, nil
}
