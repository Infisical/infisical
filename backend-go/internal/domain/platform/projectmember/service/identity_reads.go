package service

import (
	"context"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/project"
)

func identityFields(id string) map[string]any { return map[string]any{"identityId": id} }

func (s *Service) ListIdentityMemberships(ctx context.Context, actor *auth.Identity, projectID string, page models.IdentityPage) ([]models.IdentityMembership, int, error) {
	rules, err := s.deps.Update.Permission.GetProjectRules(ctx, actor, projectID)
	if err != nil {
		return nil, 0, err
	}
	if err := rules.Assert(project.IdentityActionRead.Name(), project.SubIdentity, nil); err != nil {
		return nil, 0, err
	}
	rows, total, err := s.deps.Store.ListIdentityMembers(ctx, actor.OrgID, projectID, nil, page)
	if err != nil {
		return nil, 0, err
	}
	visible := make([]models.IdentityMembership, 0, len(rows))
	for _, row := range rows {
		if rules.Can(project.IdentityActionRead.Name(), project.SubIdentity, identityFields(row.Identity.ID.String())) {
			visible = append(visible, row)
		}
	}
	return visible, total, nil
}

func (s *Service) IdentityMembershipByIdentity(ctx context.Context, actor *auth.Identity, projectID, identityID string) (*models.IdentityMembership, error) {
	notFound := errutil.NotFound("Project membership for identity with ID '%s' in project with ID '%s' not found", identityID, projectID)
	return s.readIdentityMembership(ctx, actor, projectID, identityID, notFound)
}

func (s *Service) IdentityMembershipByMembership(ctx context.Context, actor *auth.Identity, membershipID string) (*models.IdentityMembership, error) {
	notFound := errutil.NotFound("Project membership with ID '%s' not found", membershipID)
	id, err := uuid.Parse(membershipID)
	if err != nil {
		return nil, notFound
	}
	member, err := s.deps.Store.IdentityMembershipByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if member == nil || member.Scope().Kind != access.ScopeProject || member.OrgID() != actor.OrgID || member.Actor().Kind != access.ActorIdentity {
		return nil, notFound
	}
	return s.readIdentityMembership(ctx, actor, member.ProjectID(), member.Actor().ID.String(), notFound)
}

func (s *Service) readIdentityMembership(ctx context.Context, actor *auth.Identity, projectID, identityID string, notFound error) (*models.IdentityMembership, error) {
	rules, err := s.deps.Update.Permission.GetProjectRules(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := rules.Assert(project.IdentityActionRead.Name(), project.SubIdentity, identityFields(identityID)); err != nil {
		return nil, err
	}
	id, err := uuid.Parse(identityID)
	if err != nil {
		return nil, notFound
	}
	rows, _, err := s.deps.Store.ListIdentityMembers(ctx, actor.OrgID, projectID, &id, models.IdentityPage{})
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, notFound
	}
	return &rows[0], nil
}
