package service

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type ProjectPermissions interface {
	ProjectGrants(context.Context, access.Actor, uuid.UUID, string) (access.ActorGrants, error)
	FolderGrants(context.Context, access.Actor, string) ([]FolderGrant, error)
}

type AssumedActors interface {
	AssumedActor(context.Context, *auth.AssumedPrivilegeDetails) (*AssumedActor, error)
}

type AssumedActor struct {
	ID    uuid.UUID      `json:"actorId"`
	Type  auth.ActorType `json:"actorType"`
	Name  string         `json:"actorName"`
	Email string         `json:"actorEmail"`
}

type PermissionView struct {
	Permissions [][]any          `json:"permissions"`
	Memberships []MembershipView `json:"memberships"`
	Assumed     *AssumedActor    `json:"assumedPrivilegeDetails,omitempty"`
}

type MembershipView struct {
	ID      uuid.UUID        `json:"id"`
	UserID  *uuid.UUID       `json:"actorUserId"`
	GroupID *uuid.UUID       `json:"actorGroupId"`
	Roles   []MembershipRole `json:"roles"`
}

type MembershipRole struct {
	Role string `json:"role"`
}

func (s *Service) loadProjectGrants(ctx context.Context, actor *auth.Identity, projectID string) (*models.Project, access.Actor, access.ActorGrants, error) {
	effective, err := auth.EffectiveActor(ctx, actor, projectID)
	if err != nil {
		return nil, access.Actor{}, access.ActorGrants{}, err
	}
	holder := access.Actor{Kind: access.ActorKind(effective.Kind), ID: uuid.MustParse(effective.ID)}
	p, err := s.deps.Projects.FindProject(ctx, projectID)
	if err != nil {
		return nil, holder, access.ActorGrants{}, err
	}
	if p == nil {
		return nil, holder, access.ActorGrants{}, errutil.NotFound("Project with %s not found", projectID)
	}
	grants, err := s.deps.ProjectPermissions.ProjectGrants(ctx, holder, p.OrgID(), projectID)
	if err != nil {
		return nil, holder, access.ActorGrants{}, err
	}
	if p.OrgID() != actor.OrgID {
		return nil, holder, access.ActorGrants{}, errutil.Forbidden("This project does not belong to your selected organization.")
	}
	if !grants.HasMembership() {
		return nil, holder, access.ActorGrants{}, errutil.Forbidden(
			"You are not a member of this project with ID %s. Please assign this %s to the project with the appropriate permissions, then try again.",
			projectID, holder.Kind).WithName("ProjectMembershipNotFound")
	}
	return p, holder, grants, nil
}

func (s *Service) GetMyPermissions(ctx context.Context, actor *auth.Identity, projectID string) (PermissionView, error) {
	p, holder, grants, err := s.loadProjectGrants(ctx, actor, projectID)
	if err != nil {
		return PermissionView{}, err
	}
	now := time.Now()
	roleRules, err := projectRules(p.Type(), grants.Active(now))
	if err != nil {
		return PermissionView{}, err
	}
	if p.Type() == models.TypeSecretManager && !grants.HasActiveBuiltInRole("admin", now) {
		folders, err := s.deps.ProjectPermissions.FolderGrants(ctx, holder, projectID)
		if err != nil {
			return PermissionView{}, err
		}
		overrides, err := folderGrantRules(folders)
		if err != nil {
			return PermissionView{}, err
		}
		roleRules = append(roleRules, overrides...)
	}
	roleRules, err = interpolateProjectRules(ctx, actor, holder, &grants, roleRules)
	if err != nil {
		return PermissionView{}, err
	}
	packed, err := casl.PackRules(roleRules)
	if err != nil {
		return PermissionView{}, err
	}
	view := PermissionView{Memberships: membershipsView(grants, now)}
	if err := json.Unmarshal(packed, &view.Permissions); err != nil {
		return PermissionView{}, err
	}
	if assumed := auth.AssumedPrivilegeFromContext(ctx); assumed != nil && assumed.RequesterID == actor.ActorID && assumed.ProjectID == projectID {
		view.Assumed, err = s.deps.AssumedActors.AssumedActor(ctx, assumed)
		if err != nil {
			return PermissionView{}, err
		}
	}
	return view, nil
}

func interpolateProjectRules(ctx context.Context, actor *auth.Identity, holder access.Actor, grants *access.ActorGrants, entries []casl.Rule) ([]casl.Rule, error) {
	username := grants.ActorName()
	assumed := auth.AssumedPrivilegeFromContext(ctx)
	if holder.ID != actor.ActorID && assumed != nil {
		username = assumed.ActorName
	} else if actor.Actor == auth.ActorTypeUser {
		username = actor.Username
	}
	entries, err := casl.Interpolate(entries, casl.TemplateIdentity{ID: holder.ID.String(), Username: username, Metadata: grants.AttributeMap()})
	if err != nil {
		return nil, err
	}
	if scopes, ok := actor.DelegatedOAuthScopes(); ok {
		entries = narrowOAuth(entries, scopes)
	}
	return entries, nil
}

func (s *Service) projectAbility(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error) {
	_, a, err := s.identityProjectAbility(ctx, actor, projectID, false)
	return a, err
}

func (s *Service) identityProjectAbility(ctx context.Context, actor *auth.Identity, projectID string, withFolderGrants bool) (*models.Project, *casl.Ability, error) {
	p, holder, grants, err := s.loadProjectGrants(ctx, actor, projectID)
	if err != nil {
		return nil, nil, err
	}
	now := time.Now()
	rules, err := projectRules(p.Type(), grants.Active(now))
	if err != nil {
		return nil, nil, err
	}
	if withFolderGrants && p.Type() == models.TypeSecretManager && !grants.HasActiveBuiltInRole("admin", now) {
		folders, err := s.deps.ProjectPermissions.FolderGrants(ctx, holder, projectID)
		if err != nil {
			return nil, nil, err
		}
		overrides, err := folderGrantRules(folders)
		if err != nil {
			return nil, nil, err
		}
		rules = append(rules, overrides...)
	}
	rules, err = interpolateProjectRules(ctx, actor, holder, &grants, rules)
	if err != nil {
		return nil, nil, err
	}
	a, err := casl.NewAbility(rules)
	return p, a, err
}

func (s *Service) assertProjectAction(ctx context.Context, actor *auth.Identity, projectID, action, subject string) error {
	ability, err := s.projectAbility(ctx, actor, projectID)
	if err != nil {
		return err
	}
	err = ability.Assert(action, subject, nil)
	var refusal *errutil.Error
	if errors.As(err, &refusal) {
		return auditlog.Denied(refusal, auditlog.Denial{Action: action, Subject: subject})
	}
	return err
}

func membershipsView(grants access.ActorGrants, now time.Time) []MembershipView {
	memberships := grants.Memberships()
	view := make([]MembershipView, 0, len(memberships))
	for _, membership := range memberships {
		m := MembershipView{ID: membership.ID(), Roles: []MembershipRole{}}
		holder := membership.Actor()
		switch holder.Kind {
		case access.ActorUser:
			m.UserID = &holder.ID
		case access.ActorGroup:
			m.GroupID = &holder.ID
		case access.ActorIdentity:
		}
		for _, role := range membership.ActiveRoles(now) {
			m.Roles = append(m.Roles, MembershipRole{Role: role.Record().Role})
		}
		view = append(view, m)
	}
	return view
}

func projectRules(projectType models.Type, grants []access.Grant) ([]casl.Rule, error) {
	sets := make([][]casl.Rule, 0, len(grants))
	for _, grant := range grants {
		slug, builtIn := grant.BuiltInSlug()
		var entries []casl.Rule
		var err error
		switch projectType {
		case models.TypePAM, models.TypeAgentVault:
			if slug != "admin" {
				slug = "member"
			}
			if projectType == models.TypePAM {
				entries = rules.Pam[slug]
			} else {
				entries = rules.Vault[slug]
			}
		default:
			if !builtIn {
				entries, err = grant.CustomRules()
			} else if projectType == models.TypeIacManagement {
				entries = rules.Iac[slug]
			} else {
				entries = rules.Generic[slug]
			}
		}
		if err != nil {
			return nil, err
		}
		expanded := make([]casl.Rule, len(entries))
		for i, entry := range entries {
			expanded[i] = expandLegacyForbid(entry)
		}
		sets = append(sets, expanded)
	}
	return casl.MergeRules(sets...), nil
}

func expandLegacyForbid(rule casl.Rule) casl.Rule {
	if !rule.Inverted || len(rule.Subject) != 1 {
		return rule
	}
	legacy := "grant-privileges"
	var actions []string
	switch rule.Subject[0] {
	case "secrets":
		legacy = "read"
		actions = []string{"describeSecret", "readValue"}
	case "member", "identity":
		actions = []string{"assign-role", "assign-additional-privileges"}
	case "groups":
		actions = []string{"assign-role"}
	}
	if !slices.Contains(rule.Action, legacy) && slices.ContainsFunc(actions, func(action string) bool {
		return slices.Contains(rule.Action, action)
	}) {
		rule.Action = append(slices.Clone(rule.Action), legacy)
	}
	return rule
}

func narrowOAuth(entries []casl.Rule, scopes []string) []casl.Rule {
	var allowed []casl.SubjectActions
	for _, scope := range scopes {
		allowed = append(allowed, rules.OAuth[scope]...)
	}
	hasSecretAction := func(action string) bool {
		return slices.ContainsFunc(allowed, func(entry casl.SubjectActions) bool {
			return entry.Subject == "secrets" && slices.Contains(entry.Actions, action)
		})
	}
	if hasSecretAction("describeSecret") && !hasSecretAction("read") {
		for i, rule := range entries {
			if !slices.Contains(rule.Subject, "secrets") && !slices.Contains(rule.Subject, "all") || !slices.Contains(rule.Action, "read") {
				continue
			}
			rule.Action = slices.Clone(rule.Action)
			for _, action := range []string{"describeSecret", "readValue"} {
				if !slices.Contains(rule.Action, action) {
					rule.Action = append(rule.Action, action)
				}
			}
			entries[i] = rule
		}
	}
	return casl.NarrowRules(entries, allowed)
}

type FolderGrant struct {
	ID                      uuid.UUID
	Role, Environment, Path string
	Recursive               bool
}

func folderGrantRules(grants []FolderGrant) ([]casl.Rule, error) {
	var recursive, exact []FolderGrant
	type location struct{ env, path string }
	recursiveAt := make(map[location]FolderGrant)
	for _, grant := range grants {
		if grant.Recursive {
			recursive = append(recursive, grant)
			recursiveAt[location{grant.Environment, grant.Path}] = grant
		} else {
			exact = append(exact, grant)
		}
	}
	depth := func(path string) int {
		return len(strings.FieldsFunc(path, func(r rune) bool { return r == '/' }))
	}
	slices.SortStableFunc(recursive, func(a, b FolderGrant) int { return depth(a.Path) - depth(b.Path) })
	var result []casl.Rule
	for _, grant := range append(recursive, exact...) {
		table := rules.Folder
		if grant.Recursive {
			table = rules.FolderRecursive
		} else {
			for parent := grant.Path; parent != "/"; {
				parent = parent[:strings.LastIndexByte(parent, '/')]
				if parent == "" {
					parent = "/"
				}
				if ancestor, ok := recursiveAt[location{grant.Environment, parent}]; ok {
					if ancestor.Role == "edit" || ancestor.Role == "manage" || ancestor.Role == "full-access" {
						table = rules.FolderRecursive
					}
					break
				}
			}
		}
		allows, ok := table[grant.Role]
		if !ok {
			return nil, errutil.NotFound("Folder access role '%s' on grant with ID '%s' not found", grant.Role, grant.ID).WithName("FolderRoleInvalid")
		}
		var path any = grant.Path
		if grant.Recursive {
			path = map[string]any{"$glob": strings.TrimSuffix(grant.Path, "/") + "/**"}
		}
		conditions := map[string]any{"environment": grant.Environment, "secretPath": path}
		for _, deny := range rules.FolderDeny {
			var actions casl.StringList
			for _, action := range deny.Action {
				if !slices.ContainsFunc(allows, func(allow casl.Rule) bool {
					return allow.Subject[0] == deny.Subject[0] && slices.Contains(allow.Action, action)
				}) {
					actions = append(actions, action)
				}
			}
			if len(actions) != 0 {
				deny.Action, deny.Conditions = actions, conditions
				result = append(result, deny)
			}
		}
		for _, allow := range allows {
			allow.Conditions = conditions
			result = append(result, allow)
		}
	}
	return result, nil
}

// ProjectAbility returns the project and what the actor may do in it, built from the rules of the project's type.
func (s *Service) ProjectAbility(ctx context.Context, actor *auth.Identity, projectID string) (*models.Project, *casl.Ability, error) {
	return s.identityProjectAbility(ctx, actor, projectID, false)
}
