package service

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
)

type AuditAccess interface {
	ProjectRules(context.Context, *auth.Identity, string) (*casl.Ability, error)
	UserFromMembership(context.Context, uuid.UUID, string) (uuid.UUID, error)
	GroupName(context.Context, uuid.UUID) (string, error)
}
type AuditEffects interface {
	PermissionAuditRead(context.Context, *auth.Identity, string, access.Actor, string)
}
type AuditData interface {
	ProjectPrivileges(context.Context, string, access.Actor) ([]*access.Privilege, error)
	IsSecretManager(context.Context, string) (bool, error)
}
type AuditSource struct {
	ID          string
	Type        string
	Name        string
	Slug        string
	GroupID     string
	GroupName   string
	Temporary   bool
	Start, End  *time.Time
	Permissions json.RawMessage
}

func (s *Service) Audit(ctx context.Context, actor *auth.Identity, projectID, target string, kind access.ActorKind, includeFolder bool) ([]AuditSource, error) {
	holder := access.Actor{Kind: kind}
	membershipID := ""
	if kind == access.ActorUser {
		membershipID = target
		id, err := s.deps.AuditAccess.UserFromMembership(ctx, actor.OrgID, target)
		if err != nil {
			return nil, err
		}
		holder.ID = id
	}
	rules, err := s.deps.AuditAccess.ProjectRules(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	subject := project.SubMember
	var fields map[string]any
	if kind == access.ActorIdentity {
		subject = project.SubIdentity
		fields = map[string]any{"identityId": target}
	}
	if err := rules.Assert("read", subject, fields); err != nil {
		return nil, err
	}
	targetName, idName := "user", "targetUserId"
	if kind == access.ActorIdentity {
		targetName, idName = "identity", "targetIdentityId"
		holder.ID, _ = uuid.Parse(target)
	} else {
		target = holder.ID.String()
	}
	notFound := func() error {
		return errutil.NotFound("Target %s with ID '%s' is not a member of project with ID '%s' [%s=%s] [projectId=%s]", targetName, target, projectID, idName, target, projectID)
	}
	if holder.ID == uuid.Nil {
		return nil, notFound()
	}
	grants, err := s.deps.MemberRoles.FolderActorGrants(ctx, actor.OrgID, projectID, holder)
	if err != nil {
		return nil, err
	}
	if !grants.HasMembership() {
		return nil, notFound()
	}
	now := time.Now()
	sources, err := s.auditSources(ctx, grants, projectID, holder, now)
	if err != nil {
		return nil, err
	}
	includeFolder = includeFolder && !grants.HasActiveBuiltInRole(project.RoleAdmin, now)
	if includeFolder {
		includeFolder, err = s.deps.AuditData.IsSecretManager(ctx, projectID)
		if err != nil {
			return nil, err
		}
	}
	if includeFolder {
		folderGrants, err := s.deps.Store.ListGrants(ctx, projectID, holder)
		if err != nil {
			return nil, err
		}
		_, perGrant, err := models.RulesByGrant(folderGrants, now)
		if err != nil {
			return nil, err
		}
		for _, g := range folderGrants {
			r := g.Record()
			rs, ok := perGrant[r.ID]
			if !ok {
				continue
			}
			src := AuditSource{ID: r.ID.String(), Type: "additional_privilege", Name: r.Name, Temporary: r.Window != nil}
			if src.Name == "" {
				src.Name = "Folder Access"
			}
			if r.Window != nil {
				src.Start, src.End = &r.Window.Start, &r.Window.End
			}
			src.Permissions, err = casl.PackRules(rs)
			if err != nil {
				return nil, err
			}
			sources = append(sources, src)
		}
	}
	if s.deps.AuditEffects != nil {
		s.deps.AuditEffects.PermissionAuditRead(ctx, actor, projectID, holder, membershipID)
	}
	return sources, nil
}

func (s *Service) auditSources(ctx context.Context, grants access.ActorGrants, projectID string, holder access.Actor, now time.Time) ([]AuditSource, error) {
	sources := make([]AuditSource, 0)
	groups := map[uuid.UUID]string{}
	for _, membership := range grants.Memberships() {
		sourceType, groupID, groupName := "role", "", ""
		if membership.ViaGroup() {
			id := membership.Actor().ID
			name, ok := groups[id]
			if !ok {
				var err error
				name, err = s.deps.AuditAccess.GroupName(ctx, id)
				if err != nil {
					return nil, err
				}
				groups[id] = name
			}
			sourceType, groupID, groupName = "group_role", id.String(), name
		}
		for _, assignment := range membership.ActiveRoles(now) {
			r := assignment.Record()
			rs, err := s.deps.MemberRoles.GrantRules(assignment.Grant())
			if err != nil {
				return nil, err
			}
			packed, err := casl.PackRules(rs)
			if err != nil {
				return nil, err
			}
			sources = append(sources, AuditSource{ID: r.ID.String(), Type: sourceType, Name: assignment.DisplayName(), Slug: r.Role, GroupID: groupID, GroupName: groupName, Temporary: r.IsTemporary, Start: r.TemporaryAccessStartTime, End: r.TemporaryAccessEndTime, Permissions: packed})
		}
	}
	privileges, err := s.deps.AuditData.ProjectPrivileges(ctx, projectID, holder)
	if err != nil {
		return nil, err
	}
	for _, privilege := range privileges {
		if !privilege.IsActive(now) {
			continue
		}
		rs, err := s.deps.MemberRoles.GrantRules(privilege.Grant())
		if err != nil {
			return nil, err
		}
		packed, err := casl.PackRules(rs)
		if err != nil {
			return nil, err
		}
		p := privilege.Record()
		if p.Name == "" {
			p.Name = "Additional Privilege"
		}
		sources = append(sources, AuditSource{ID: p.ID.String(), Type: "additional_privilege", Name: p.Name, Temporary: p.IsTemporary, Start: p.StartsAt, End: p.EndsAt, Permissions: packed})
	}
	return sources, nil
}
