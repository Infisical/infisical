package service

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// ProjectPermission is the actor's Certificate Manager project permission.
type ProjectPermission struct {
	// Rules are evaluated as the TS backend does: the last matching rule decides.
	Rules *casl.Ability
	// IsAdmin is true when the actor holds the admin role in the project.
	IsAdmin bool
}

// Assert refuses unless the rules allow action on subject, as a denial the audit log records.
func (p *ProjectPermission) Assert(action, subject string, fields map[string]any) error {
	return assertAbility(p.Rules, action, subject, fields)
}

func assertAbility(ability *casl.Ability, action, subject string, fields map[string]any) error {
	err := ability.Assert(action, subject, fields)
	if err == nil {
		return nil
	}
	var refusal *errutil.Error
	if errors.As(err, &refusal) {
		return auditlog.Denied(refusal, auditlog.Denial{Action: action, Subject: subject, SubjectFields: fields})
	}
	return err
}

func assertRules(rules []casl.Rule, action, subject string, fields map[string]any) error {
	ability, err := casl.NewAbility(rules)
	if err != nil {
		return err
	}
	return assertAbility(ability, action, subject, fields)
}

// ApplicationPermission builds what the actor may do on the application from the roles it holds on
// it, with the project-admin rules for a project admin. An actor with no role on it that is not a
// project admin is refused.
func (s *Service) ApplicationPermission(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID) (*models.Permission, error) {
	scopes, delegated := actor.DelegatedOAuthScopes()
	access, err := s.deps.ProjectMembership.FindProjectAccess(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if access == nil {
		if err := s.deps.ProjectMembership.AssertOrgMember(ctx, actor); err != nil {
			return nil, err
		}
		access = &ProjectAccess{}
	}
	grants, err := s.deps.ApplicationGrants.ApplicationGrants(ctx, actor, projectID, applicationID)
	if err != nil {
		return nil, err
	}
	return models.NewPermission(models.PermissionInput{
		Grants: grants, IsProjectAdmin: access.IsAdmin, IsProjectMember: access.IsMember,
		OAuthScopes: scopes, Delegated: delegated,
	})
}

// AssertApplication refuses unless the actor may perform action on the application.
func (s *Service) AssertApplication(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID, subject, action string) error {
	permission, err := s.ApplicationPermission(ctx, actor, projectID, applicationID)
	if err != nil {
		return err
	}
	return assertRules(permission.Rules, action, subject, nil)
}

func (s *Service) assertApplication(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID, action string) error {
	return s.AssertApplication(ctx, actor, projectID, applicationID, models.SubApplication, action)
}
