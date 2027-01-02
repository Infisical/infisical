package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// AutoApprovalCatalog lists the App Connection checks a policy's scope can use. No App Connection or AI provider is
// ported, so the catalog is always empty: it matches what NewAutoApprovalConfig accepts.
type AutoApprovalCatalog struct {
	ProjectID string
}

func (s *Service) GetAutoApprovalCatalog(ctx context.Context, actor *auth.Identity, policyType string, in ScopeInput) (*AutoApprovalCatalog, error) {
	target, err := s.autoApprovalScope(ctx, actor, policyType, in, models.PolicyActionRead)
	if err != nil {
		return nil, err
	}
	return &AutoApprovalCatalog{ProjectID: target.ProjectID}, nil
}

// ListAutoApprovalOptions reads condition values from the connected service. No App Connection provider is ported.
func (s *Service) ListAutoApprovalOptions(ctx context.Context, actor *auth.Identity, policyType string, in ScopeInput) error {
	if _, err := s.autoApprovalScope(ctx, actor, policyType, in, models.PolicyActionEdit); err != nil {
		return err
	}
	return errutil.NotImplemented("Auto-approval options from App Connections are not available yet")
}

func (s *Service) autoApprovalScope(ctx context.Context, actor *auth.Identity, policyType string, in ScopeInput, action models.PolicyManagementAction) (ScopeTarget, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return ScopeTarget{}, err
	}
	target, err := s.resolveScope(ctx, t, in.Scope, in.ScopeID, actor.OrgID.String())
	if err != nil {
		return ScopeTarget{}, err
	}
	if err := s.assertCanManagePolicy(ctx, t, target, actor, action); err != nil {
		return ScopeTarget{}, err
	}
	return target, nil
}
