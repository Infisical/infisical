package service

import (
	"context"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identitylisting/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/searchresource"
)

func (s *Service) assertActorReadsIdentities(ctx context.Context, actor *auth.Identity) error {
	permission, err := s.deps.Permissions.GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	if err != nil {
		return err
	}
	return assertReadIdentities(permission)
}

// PageOrgIdentityMemberships lists the actor's org identity rows that hold a role, project-owned
// identities included, by lower-cased name.
func (s *Service) PageOrgIdentityMemberships(ctx context.Context, actor *auth.Identity, name string, roles []string, page Page) ([]OrgMembership, int, error) {
	if err := s.assertActorReadsIdentities(ctx, actor); err != nil {
		return nil, 0, err
	}
	var filter searchresource.Filter
	if name != "" {
		filter.Attributes = append(filter.Attributes, searchresource.Attribute{Name: "name", Condition: searchresource.Contains(name)})
	}
	if len(roles) > 0 {
		filter.Attributes = append(filter.Attributes, searchresource.Attribute{Name: "role", Condition: searchresource.In(roles...)})
	}
	search, err := searchresource.CompileMembershipSearch(filter, slugRoleColumns)
	if err != nil {
		return nil, 0, err
	}
	all, err := s.load(ctx, models.ScopeQuery{OrgID: actor.OrgID, IncludeOrg: true}, loadOptions{})
	if err != nil {
		return nil, 0, err
	}
	matches, err := matching(all, search)
	if err != nil {
		return nil, 0, err
	}
	rows := searchresource.Page(sorted(matches, lowerName, page.Descending), page.Limit, page.Offset)
	docs, err := s.toOrgMemberships(ctx, rows, true, true)
	if err != nil {
		return nil, 0, err
	}
	return docs, len(matches), nil
}

func lowerName(c candidate) *string {
	name := strings.ToLower(c.identity.Name)
	return &name
}

// GetOrgIdentityMembership is the identity's row in the actor's org; one without a role is not found.
func (s *Service) GetOrgIdentityMembership(ctx context.Context, actor *auth.Identity, identityID uuid.UUID) (*OrgMembership, error) {
	if err := s.assertActorReadsIdentities(ctx, actor); err != nil {
		return nil, err
	}
	found, err := s.load(ctx, models.ScopeQuery{OrgID: actor.OrgID, IncludeOrg: true, IdentityID: &identityID}, loadOptions{})
	if err != nil {
		return nil, err
	}
	if len(found) == 0 {
		return nil, errutil.NotFound("Identity membership not found")
	}
	docs, err := s.toOrgMemberships(ctx, found[:1], true, true)
	if err != nil || len(docs) == 0 {
		return nil, err
	}
	return &docs[0], nil
}
