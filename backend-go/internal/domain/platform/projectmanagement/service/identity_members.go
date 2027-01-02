package service

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type IdentityFact struct {
	ID, OrgID                 uuid.UUID
	Name                      string
	ProjectID                 *string
	Disabled, DeleteProtected bool
}

type IdentityMetadata struct{ ID, Key, Value string }

type IdentityDetails struct {
	Methods, LockedMethods []string
	Metadata               []IdentityMetadata
}

type IdentityDirectory interface {
	Facts(context.Context, []uuid.UUID) (map[uuid.UUID]IdentityFact, error)
	Details(context.Context, []uuid.UUID, bool, bool) (map[uuid.UUID]IdentityDetails, error)
	Available(context.Context, ac.Scope) ([]IdentityFact, error)
}

type IdentityMemberReader interface {
	List(context.Context, ac.Scope) ([]*ac.Membership, error)
	Find(context.Context, ac.Scope, uuid.UUID) (*ac.Membership, error)
	ByID(context.Context, uuid.UUID) (*ac.Membership, error)
}

type IdentityMemberTx interface {
	Add(context.Context, *ac.Membership, uuid.UUID) error
	Change(context.Context, *ac.Membership, []ac.RoleInput, ac.CustomRoleIDs, string) (*ac.Membership, error)
	Remove(context.Context, *ac.Membership, string) (*ac.Membership, error)
}

type IdentityMemberPolicy interface {
	AssertOrgIdentityRead(context.Context, *auth.Identity) error
	ActiveOrgAccess(context.Context, uuid.UUID, uuid.UUID) (bool, error)
	NewPrivilegeSystem(context.Context, uuid.UUID) (bool, error)
}

type IdentityRoleLookup interface {
	FindBySlug(context.Context, ac.RoleOwner, string) (*ac.Role, error)
}

type IdentityMemberDeps struct {
	Directory IdentityDirectory
	Members   IdentityMemberReader
	Policy    IdentityMemberPolicy
	Roles     IdentityRoleLookup
	Plan      EncryptionPlan
	Write     func(context.Context, func(context.Context, IdentityMemberTx) error) error
	Changed   func(context.Context, ac.Scope)
}

type IdentityMember struct {
	Membership *ac.Membership
	Identity   IdentityFact
	Details    IdentityDetails
	Project    *models.Project
}

type IdentityMemberPage struct {
	Limit              *int
	Offset             int
	Search             string
	Roles              []string
	Legacy, Descending bool
}

func identitySubject(id string) map[string]any {
	return map[string]any{"identityId": id}
}

func assertIdentityAbility(a *casl.Ability, action string, fields map[string]any) error {
	err := a.Assert(action, "identity", fields)
	var refusal *errutil.Error
	if errors.As(err, &refusal) {
		return audit.Denied(refusal, audit.Denial{Action: action, Subject: "identity"})
	}
	return err
}

func (s *Service) ListIdentityMembers(ctx context.Context, actor *auth.Identity, projectID string, page IdentityMemberPage) ([]IdentityMember, int, error) {
	p, a, err := s.identityProjectAbility(ctx, actor, projectID, !page.Legacy)
	if err != nil {
		return nil, 0, err
	}
	if err := assertIdentityAbility(a, "read", nil); err != nil {
		return nil, 0, err
	}
	rows, err := s.deps.IdentityMembers.Members.List(ctx, ac.ProjectScope(actor.OrgID, projectID))
	if err != nil {
		return nil, 0, err
	}
	ids := make([]uuid.UUID, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, row.Actor().ID)
	}
	facts, err := s.deps.IdentityMembers.Directory.Facts(ctx, ids)
	if err != nil {
		return nil, 0, err
	}
	matches := make([]IdentityMember, 0, len(rows))
	for _, row := range rows {
		fact, ok := facts[row.Actor().ID]
		if !ok || !strings.Contains(strings.ToLower(fact.Name), strings.ToLower(page.Search)) {
			continue
		}
		roles := row.Roles()
		if !page.Legacy && len(roles) == 0 {
			continue
		}
		if len(page.Roles) != 0 && !slices.ContainsFunc(roles, func(r ac.RoleAssignment) bool {
			return slices.Contains(page.Roles, r.Record().Role) || slices.Contains(page.Roles, r.EffectiveSlug())
		}) {
			continue
		}
		matches = append(matches, IdentityMember{Membership: row, Identity: fact, Project: p})
	}
	slices.SortStableFunc(matches, func(a, b IdentityMember) int {
		x, y := a.Identity.Name, b.Identity.Name
		if !page.Legacy {
			x, y = strings.ToLower(x), strings.ToLower(y)
		}
		if page.Descending {
			x, y = y, x
		}
		if x == y {
			return strings.Compare(a.Membership.ID().String(), b.Membership.ID().String())
		}
		return strings.Compare(x, y)
	})
	count := len(matches)
	start := min(page.Offset, count)
	end := count
	if page.Limit != nil {
		end = start + min(*page.Limit, count-start)
	}
	matches = matches[start:end]
	visible := make([]IdentityMember, 0, len(matches))
	for _, m := range matches {
		if len(m.Membership.Roles()) > 0 && a.Can("read", "identity", identitySubject(m.Identity.ID.String())) {
			visible = append(visible, m)
		}
	}
	if err := s.enrichIdentityMembers(ctx, visible, !page.Legacy, false); err != nil {
		return nil, 0, err
	}
	return visible, count, nil
}

func (s *Service) enrichIdentityMembers(ctx context.Context, members []IdentityMember, lockouts, metadata bool) error {
	if len(members) == 0 {
		return nil
	}
	ids := make([]uuid.UUID, len(members))
	for i, m := range members {
		ids[i] = m.Identity.ID
	}
	details, err := s.deps.IdentityMembers.Directory.Details(ctx, ids, lockouts, metadata)
	if err != nil {
		return err
	}
	for i := range members {
		members[i].Details = details[ids[i]]
	}
	return nil
}

func (s *Service) GetIdentityMember(ctx context.Context, actor *auth.Identity, projectID, identityID string, legacy bool) (IdentityMember, error) {
	missing := errutil.NotFound("Identity membership not found")
	if legacy {
		missing = errutil.NotFound("Project membership for identity with ID '%s' in project with ID '%s' not found", identityID, projectID)
	}
	return s.getIdentityMember(ctx, actor, projectID, identityID, legacy, missing)
}

func (s *Service) GetIdentityMemberByMembershipID(ctx context.Context, actor *auth.Identity, rawID string) (IdentityMember, error) {
	missing := errutil.NotFound("Project membership with ID '%s' not found", rawID)
	id, err := uuid.Parse(rawID)
	if err != nil || len(rawID) != 36 {
		return IdentityMember{}, missing
	}
	row, err := s.deps.IdentityMembers.Members.ByID(ctx, id)
	if err != nil {
		return IdentityMember{}, err
	}
	if row == nil || row.Scope().Kind != ac.ScopeProject || row.OrgID() != actor.OrgID || row.Actor().Kind != ac.ActorIdentity {
		return IdentityMember{}, missing
	}
	return s.getIdentityMember(ctx, actor, row.ProjectID(), row.Actor().ID.String(), true, missing)
}

func (s *Service) getIdentityMember(ctx context.Context, actor *auth.Identity, projectID, identityID string, legacy bool, missing error) (IdentityMember, error) {
	p, a, err := s.identityProjectAbility(ctx, actor, projectID, !legacy)
	if err != nil {
		return IdentityMember{}, err
	}
	if err := assertIdentityAbility(a, "read", identitySubject(identityID)); err != nil {
		return IdentityMember{}, err
	}
	id, err := uuid.Parse(identityID)
	if err != nil || len(identityID) != 36 {
		return IdentityMember{}, missing
	}
	row, err := s.deps.IdentityMembers.Members.Find(ctx, ac.ProjectScope(actor.OrgID, projectID), id)
	if err != nil {
		return IdentityMember{}, err
	}
	if row == nil || len(row.Roles()) == 0 {
		return IdentityMember{}, missing
	}
	facts, err := s.deps.IdentityMembers.Directory.Facts(ctx, []uuid.UUID{id})
	if err != nil {
		return IdentityMember{}, err
	}
	fact, ok := facts[id]
	if !ok {
		return IdentityMember{}, missing
	}
	members := []IdentityMember{{Membership: row, Identity: fact, Project: p}}
	if err := s.enrichIdentityMembers(ctx, members, !legacy, !legacy); err != nil {
		return IdentityMember{}, err
	}
	return members[0], nil
}

func (s *Service) AvailableIdentityMembers(ctx context.Context, actor *auth.Identity, projectID string) ([]IdentityFact, error) {
	if err := s.deps.IdentityMembers.Policy.AssertOrgIdentityRead(ctx, actor); err != nil {
		return nil, err
	}
	p, err := s.deps.Projects.FindProject(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if p == nil || p.OrgID() != actor.OrgID {
		return nil, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	return s.deps.IdentityMembers.Directory.Available(ctx, ac.ProjectScope(actor.OrgID, projectID))
}

var identityBuiltInRoles = []string{"admin", "member", "custom", "viewer", "no-access", "cryptographic-operator", "iac-operator", "iac-planner"}

func (s *Service) identityRolePermissions(ctx context.Context, p *models.Project, slugs []string, ignoreMissing bool) ([]casl.RolePermission, ac.CustomRoleIDs, error) {
	perms := make([]casl.RolePermission, 0, len(slugs))
	ids := ac.CustomRoleIDs{}
	var missing []string
	for _, slug := range slugs {
		if slug == "no-access" {
			continue
		}
		grant := ac.RestoreGrant(slug, nil)
		if !slices.Contains(identityBuiltInRoles, slug) {
			role, err := s.deps.IdentityMembers.Roles.FindBySlug(ctx, ac.ProjectRoles(p.ID()), slug)
			if err != nil {
				return nil, nil, err
			}
			if role == nil {
				missing = append(missing, slug)
				continue
			}
			grant = role.Grant()
			ids[slug] = role.ID()
		}
		rules, err := projectRules(p.Type(), []ac.Grant{grant})
		if err != nil {
			return nil, nil, err
		}
		a, err := casl.NewAbility(rules)
		if err != nil {
			return nil, nil, err
		}
		perms = append(perms, casl.RolePermission{Permission: a, RoleSlug: slug})
	}
	if !ignoreMissing && len(missing) != 0 {
		return nil, nil, errutil.NotFound("Specified roles '%s' was not found in the project with ID '%s'", strings.Join(missing, ","), p.ID())
	}
	return perms, ids, nil
}

func identityProductPolicy(p *models.Project) (label, retain string) {
	switch p.Type() {
	case models.TypeCertificateManager:
		return "Certificate Manager", "Certificate Manager must keep at least one admin"
	case models.TypePAM:
		return "Privileged Access Manager", "Privileged Access Manager must keep at least one admin"
	case models.TypeAgentVault:
		return "Agent Vault", "This project must keep at least one admin"
	default:
		return "", ""
	}
}

func (s *Service) assertIdentityTemporary(ctx context.Context, projectID string, roles []ac.RoleInput) error {
	if !slices.ContainsFunc(roles, func(r ac.RoleInput) bool { return r.IsTemporary }) {
		return nil
	}
	p, err := s.deps.Projects.FindProject(ctx, projectID)
	if err != nil {
		return err
	}
	if p == nil {
		return errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	if p.Type() == models.TypeSecretManager && !s.deps.IdentityMembers.Plan.Plan(ctx, p.OrgID()).Allows(license.ProductSecretsTemporaryAccess) {
		return errutil.BadRequest("Temporary access is not available on your current plan. Please upgrade to continue.")
	}
	return nil
}

func (s *Service) ChangeIdentityMember(ctx context.Context, actor *auth.Identity, projectID, identityID, action string, roles []ac.RoleInput) (*ac.Membership, error) {
	d := s.deps.IdentityMembers
	if action == "create" {
		if err := ac.AssertValidRoles(ac.ActorIdentity, roles); err != nil {
			return nil, err
		}
		if err := s.assertIdentityTemporary(ctx, projectID, roles); err != nil {
			return nil, err
		}
	}
	p, a, err := s.identityProjectAbility(ctx, actor, projectID, true)
	if err != nil {
		return nil, err
	}
	fields := identitySubject(identityID)
	checkFields := fields
	if action == "create" {
		checkFields = nil
	}
	if err := assertIdentityAbility(a, action, checkFields); err != nil {
		return nil, err
	}
	label, retain := identityProductPolicy(p)
	if label != "" {
		for _, r := range roles {
			if r.Role != "admin" && r.Role != "member" {
				return nil, errutil.BadRequest("%s only supports Admin and Member roles.", label)
			}
		}
		if len(roles) > 1 {
			return nil, errutil.BadRequest("%s memberships hold a single role.", label)
		}
	}
	id, parseErr := uuid.Parse(identityID)
	validID := parseErr == nil && len(identityID) == 36
	assertOrg := func() error {
		if validID {
			active, err := d.Policy.ActiveOrgAccess(ctx, actor.OrgID, id)
			if err != nil {
				return err
			}
			if active {
				return nil
			}
		}
		return errutil.BadRequest("Machine identity '%s' is not an active member of this organization", identityID)
	}
	if action == "create" {
		if err := assertOrg(); err != nil {
			return nil, err
		}
	}
	missing := errutil.NotFound("Identity with ID '%s' not found", identityID)
	if action == "delete" {
		missing = errutil.NotFound("Machine identity with ID '%s' not found", identityID)
	}
	if !validID {
		return nil, missing
	}
	facts, err := d.Directory.Facts(ctx, []uuid.UUID{id})
	if err != nil {
		return nil, err
	}
	fact, ok := facts[id]
	if !ok {
		return nil, missing
	}
	if fact.ProjectID != nil && (action != "edit" || *fact.ProjectID != projectID) {
		verb := action
		if verb == "edit" {
			verb = "update"
		}
		return nil, errutil.BadRequest("Failed to %s project membership for a project scoped identity", verb)
	}
	if action == "edit" && fact.ProjectID == nil {
		if err := assertOrg(); err != nil {
			return nil, err
		}
	}
	scope := ac.ProjectScope(actor.OrgID, projectID)
	var current *ac.Membership
	if action != "create" {
		current, err = d.Members.Find(ctx, scope, id)
		if err != nil {
			return nil, err
		}
	}
	newSystem, err := d.Policy.NewPrivilegeSystem(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	permission := casl.NewActorPermission(a, newSystem)
	check := casl.BoundsCheck{Actions: []string{"assign-role", "grant-privileges"}, Subject: "identity", Fields: fields}
	if action != "create" {
		var held []string
		if current != nil {
			held = current.BoundedRoleSlugs(time.Now())
		}
		old, _, err := s.identityRolePermissions(ctx, p, held, true)
		if err != nil {
			return nil, err
		}
		check.Message = "Failed to change the roles of a more privileged identity"
		if action == "delete" {
			check.Actions = []string{"delete"}
			check.Message = "Failed to remove a more privileged identity from the project"
		}
		if err := permission.AssertOutranks(check, old); err != nil {
			return nil, err
		}
	}
	noMembership := errutil.BadRequest("Identity doesn't have membership")
	now := time.Now()
	if action == "delete" {
		if current == nil {
			return nil, noMembership
		}
		if actor.ActorID == id {
			return nil, errutil.BadRequest("You can't delete your own membership")
		}
		var removed *ac.Membership
		err := d.Write(ctx, func(ctx context.Context, tx IdentityMemberTx) error {
			var err error
			removed, err = tx.Remove(ctx, current, retain)
			return err
		})
		if err != nil {
			return nil, err
		}
		if removed == nil {
			return nil, noMembership
		}
		d.Changed(ctx, scope)
		return removed, nil
	}
	slugs := make([]string, len(roles))
	for i, r := range roles {
		slugs[i] = r.Role
	}
	requested, custom, err := s.identityRolePermissions(ctx, p, slugs, false)
	if err != nil {
		return nil, err
	}
	verb := "create"
	if action == "edit" {
		verb = "update"
	}
	check.Message = "Failed to " + verb + " identity project membership"
	if err := permission.AssertCanGrant(check, requested); err != nil {
		return nil, err
	}
	if len(custom) > 0 {
		if err := ac.AssertPlanAllowsRoles(ac.ActorIdentity, roles, identityBuiltInRoles, d.Plan.Plan(ctx, p.OrgID()).Has(license.FeatureRbac)); err != nil {
			return nil, err
		}
	}
	if action == "edit" {
		if err := ac.AssertValidRoles(ac.ActorIdentity, roles); err != nil {
			return nil, err
		}
		if err := s.assertIdentityTemporary(ctx, projectID, roles); err != nil {
			return nil, err
		}
		if current == nil {
			return nil, noMembership
		}
		var changed *ac.Membership
		err := d.Write(ctx, func(ctx context.Context, tx IdentityMemberTx) error {
			var err error
			changed, err = tx.Change(ctx, current, roles, custom, retain)
			return err
		})
		return changed, err
	}
	row, err := ac.NewMembership(ac.NewMembershipInput{Scope: scope, Actor: ac.Actor{Kind: ac.ActorIdentity, ID: id}, Roles: roles, CustomRoleIDs: custom}, now)
	if err != nil {
		return nil, err
	}
	root := actor.RootOrgID
	if root == uuid.Nil {
		root = actor.OrgID
	}
	if err := d.Write(ctx, func(ctx context.Context, tx IdentityMemberTx) error { return tx.Add(ctx, row, root) }); err != nil {
		return nil, err
	}
	d.Changed(ctx, scope)
	return row, nil
}
