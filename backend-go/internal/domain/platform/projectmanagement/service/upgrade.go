package service

import (
	"context"
	"errors"
	"time"

	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// GetUpgradeStatus is the project's E2EE-to-server-side upgrade status, for anyone who can describe
// its secrets; the combined "read" secrets action counts.
func (s *Service) GetUpgradeStatus(ctx context.Context, actor *auth.Identity, projectID string) (*string, error) {
	p, ability, err := s.identityProjectAbility(ctx, actor, projectID, true)
	if err != nil {
		return nil, err
	}
	if !ability.Can("describeSecret", "secrets", nil) && !ability.Can("read", "secrets", nil) {
		err := ability.Assert("describeSecret", "secrets", nil)
		var refusal *errutil.Error
		if errors.As(err, &refusal) {
			return nil, auditlog.Denied(refusal, auditlog.Denial{Action: "describeSecret", Subject: "secrets"})
		}
		return nil, err
	}
	status := p.Record().UpgradeStatus
	if status != nil && *status == "" {
		return nil, nil
	}
	return status, nil
}

// UpgradeProject checks who may upgrade a legacy E2EE project; the upgrade itself (the
// upgrade-project-to-ghost queue job) is not ported.
func (s *Service) UpgradeProject(ctx context.Context, actor *auth.Identity, projectID string) error {
	_, _, grants, err := s.loadProjectGrants(ctx, actor, projectID)
	if err != nil {
		return err
	}
	if err := s.assertProjectAction(ctx, actor, projectID, "delete", "workspace"); err != nil {
		return err
	}
	if !grants.HasActiveBuiltInRole("admin", time.Now()) {
		return errutil.Forbidden("User must be admin")
	}
	return errutil.NotImplemented("Upgrading a legacy end-to-end encrypted project is not supported yet")
}
