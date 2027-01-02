package service

import (
	"context"
	"strings"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
)

type MemberRoles interface {
	FolderActorGrants(context.Context, uuid.UUID, string, access.Actor) (access.ActorGrants, error)
	GrantRules(access.Grant) ([]casl.Rule, error)
}

func (s *Service) Roster(ctx context.Context, actor *auth.Identity, loc Location, kind access.ActorKind, limit, offset int, search string) (*models.Roster, error) {
	folder, _, err := s.managedFolder(ctx, actor, loc)
	if err != nil {
		return nil, err
	}
	members, total, err := s.deps.Roster.Page(ctx, actor.OrgID, loc.ProjectID, kind, limit, offset, search)
	if err != nil {
		return nil, err
	}
	result := &models.Roster{WithAccess: []models.RosterEntry{}, WithoutAccess: []models.RosterEntry{}, TotalCount: total}
	now := time.Now()
	for _, member := range members {
		holder := access.Actor{Kind: kind, ID: member.ID}
		grants, err := s.deps.MemberRoles.FolderActorGrants(ctx, actor.OrgID, loc.ProjectID, holder)
		if err != nil {
			return nil, err
		}
		entry := models.RosterEntry{Member: member}
		activeRoles, grantingRoles, admin, err := s.rosterRoles(grants, folder, now)
		if err != nil {
			return nil, err
		}
		entry.IsAdmin = admin
		folderGrants, err := s.deps.Store.ListGrants(ctx, loc.ProjectID, holder)
		if err != nil {
			return nil, err
		}
		for _, grant := range folderGrants {
			r := grant.Record()
			if r.Folder.ID == folder.ID {
				entry.Direct = grant
				continue
			}
			if r.Folder.Environment != folder.Environment || !r.Recursive || !grant.Active(now) {
				continue
			}
			ancestor := strings.TrimSuffix(r.Folder.Path, "/") + "/"
			if strings.HasPrefix(folder.Path, ancestor) && (entry.Inherited == nil || len(entry.Inherited.Record().Folder.Path) < len(r.Folder.Path)) {
				entry.Inherited = grant
			}
		}
		if entry.IsAdmin || len(grantingRoles) > 0 || entry.Direct != nil || entry.Inherited != nil {
			entry.Roles = grantingRoles
			result.WithAccess = append(result.WithAccess, entry)
		} else {
			entry.Roles = activeRoles
			result.WithoutAccess = append(result.WithoutAccess, entry)
		}
	}
	return result, nil
}

func (s *Service) rosterRoles(grants access.ActorGrants, folder *models.Folder, now time.Time) (active, granting []models.MemberRole, admin bool, err error) {
	active, granting = []models.MemberRole{}, []models.MemberRole{}
	seen := make(map[string]bool)
	fields := map[string]any{"secretPath": folder.Path, "environment": folder.Environment}
	for _, m := range grants.Memberships() {
		if m.Scope().Kind != access.ScopeProject {
			continue
		}
		for _, role := range m.ActiveRoles(now) {
			r := role.Record()
			slug := role.EffectiveSlug()
			key := slug
			if r.CustomRoleID != nil {
				key = r.CustomRoleID.String()
			}
			if seen[key] {
				continue
			}
			seen[key] = true
			admin = admin || role.IsBuiltIn(project.RoleAdmin)
			name := rosterRoleName(role)
			view := models.MemberRole{ID: r.CustomRoleID, Slug: slug, Name: name}
			active = append(active, view)
			rules, e := s.deps.MemberRoles.GrantRules(role.Grant())
			if e != nil {
				return nil, nil, false, e
			}
			ability, e := casl.NewAbility(rules)
			if e != nil {
				return nil, nil, false, e
			}
			if grantsFolderAccess(ability, fields) {
				granting = append(granting, view)
			}
		}
	}
	return active, granting, admin, nil
}

func rosterRoleName(role access.RoleAssignment) string {
	if role.IsCustom() {
		return role.DisplayName()
	}
	switch role.EffectiveSlug() {
	case "admin":
		return "Admin"
	case "member":
		return "Member"
	case "viewer":
		return "Viewer"
	case "no-access":
		return "No Access"
	case "kms-cryptographic-operator":
		return "Cryptographic Operator"
	default:
		return role.EffectiveSlug()
	}
}

func grantsFolderAccess(ability *casl.Ability, fields map[string]any) bool {
	for i := range models.FolderProbes {
		rule := &models.FolderProbes[i]
		for _, action := range rule.Action {
			if ability.Can(action, rule.Subject[0], fields) {
				return true
			}
		}
	}
	return false
}
