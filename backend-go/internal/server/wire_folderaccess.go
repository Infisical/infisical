package server

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	folderhandler "github.com/infisical/api/internal/domain/platform/folderaccess/handler"
	foldermodels "github.com/infisical/api/internal/domain/platform/folderaccess/models"
	folderservice "github.com/infisical/api/internal/domain/platform/folderaccess/service"
	folderstore "github.com/infisical/api/internal/domain/platform/folderaccess/store"
	groupstore "github.com/infisical/api/internal/domain/platform/group/store"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	telemetry "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *folderhandler.Handler
	RegisterDomain(Domain{
		Name: "platform/folderaccess",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			counters := keystore.NewPgKeyValueStore(w.Infra.DB, w.Logger)
			build := func(c pgtx.Conn) folderstore.Store { return folderstore.NewPostgres(c, counters) }
			st := build(conn)
			adapter := folderAccessAdapter{w: w, store: st}
			svc := folderservice.New(ctx, w.Logger, &folderservice.Deps{
				Store: st, Tx: pgtx.NewRunner(w.Infra.DB, build), Plan: adapter,
				Permission: adapter, Targets: adapter, Effects: adapter,
				Roster: folderstore.NewRoster(conn), MemberRoles: adapter, AuditAccess: adapter, AuditEffects: adapter, AuditData: adapter,
			})
			Provide(w, "platform/folderaccess", svc)
			handler = folderhandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/projects", handler.Register) },
	})
}

type folderAccessAdapter struct {
	w     *Wiring
	store folderstore.Store
}

func (a folderAccessAdapter) FolderRBAC(ctx context.Context, org uuid.UUID) bool {
	return (groupDeletePlan{a.w}).ProjectPlan(ctx, org).Has(license.FeatureSecretsFolderRbac)
}

func (a folderAccessAdapter) FolderTarget(ctx context.Context, org uuid.UUID, p string, holder access.Actor) (bool, bool, error) {
	grants, err := a.FolderActorGrants(ctx, org, p, holder)
	hasProject := false
	for _, m := range grants.Memberships() {
		if m.Scope().Kind == access.ScopeProject {
			hasProject = true
			break
		}
	}
	return hasProject, grants.HasActiveBuiltInRole(project.RoleAdmin, time.Now()), err
}

func (a folderAccessAdapter) FolderActorGrants(ctx context.Context, org uuid.UUID, p string, holder access.Actor) (access.ActorGrants, error) {
	return Resolve[*accessservice.ActorGrants](a.w, ActorGrantsServiceName).Get(ctx, holder, access.ProjectScope(org, p))
}

func (a folderAccessAdapter) ProjectRules(ctx context.Context, actor *auth.Identity, p string) (*casl.Ability, error) {
	return a.resolveRules(ctx, actor, p, permission.ActionProjectTypeAny)
}

func (a folderAccessAdapter) resolveRules(ctx context.Context, actor *auth.Identity, p string, kind permission.ActionProjectType) (*casl.Ability, error) {
	r, err := a.w.Services.Platform.Permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID, ProjectID: p, ActionProjectType: kind,
	})
	if err != nil {
		return nil, err
	}
	return r.Permission.Rules, nil
}

func (a folderAccessAdapter) FolderRules(ctx context.Context, actor *auth.Identity, p string) (*casl.Ability, error) {
	base, err := a.resolveRules(ctx, actor, p, permission.ActionProjectTypeSecretManager)
	if err != nil {
		return nil, err
	}
	kind := access.ActorUser
	if actor.Actor == auth.ActorTypeIdentity {
		kind = access.ActorIdentity
	}
	holder := access.Actor{ID: actor.ActorID, Kind: kind}
	grants, err := a.FolderActorGrants(ctx, actor.OrgID, p, holder)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	if grants.HasActiveBuiltInRole(project.RoleAdmin, now) {
		return casl.NewAbility(append([]casl.Rule{{Action: casl.StringList{foldermodels.ManageAccess}, Subject: casl.StringList{project.SubSecretFolders}}}, base.Rules()...))
	}
	fs, err := a.store.ListGrants(ctx, p, holder)
	if err != nil {
		return nil, err
	}
	overrides, _, err := foldermodels.RulesByGrant(fs, now)
	if err != nil {
		return nil, err
	}
	return casl.NewAbility(append(base.Rules(), overrides...))
}

func (a folderAccessAdapter) GrantRules(grant access.Grant) ([]casl.Rule, error) {
	if grant.IsCustom() {
		return grant.CustomRules()
	}
	slug, _ := grant.BuiltInSlug()
	rules, _ := groupProjectBuiltInRules(slug)
	raw, err := json.Marshal(rules)
	if err != nil {
		return nil, err
	}
	var out []casl.Rule
	err = json.Unmarshal(raw, &out)
	if err == nil && slug == project.RoleAdmin {
		for i := range out {
			if len(out[i].Subject) == 1 && out[i].Subject[0] == project.SubSecretFolders {
				out[i].Action = casl.StringList{"edit", "create", "delete", foldermodels.ManageAccess}
				break
			}
		}
	}
	return out, err
}

func (a folderAccessAdapter) IsSecretManager(ctx context.Context, projectID string) (bool, error) {
	p, err := groupstore.NewPostgres(pgtx.PoolConn(a.w.Infra.DB)).FindProjectScope(ctx, projectID)
	return p != nil && p.Type == string(permission.ActionProjectTypeSecretManager), err
}

func (a folderAccessAdapter) ProjectPrivileges(ctx context.Context, projectID string, holder access.Actor) ([]*access.Privilege, error) {
	return accessstore.NewPrivilegesPostgres(pgtx.PoolConn(a.w.Infra.DB)).ListForHolder(ctx, projectID, holder)
}

func (a folderAccessAdapter) UserFromMembership(ctx context.Context, org uuid.UUID, id string) (uuid.UUID, error) {
	parsed, err := uuid.Parse(id)
	if err == nil {
		m, findErr := accessstore.NewMembershipsPostgres(pgtx.PoolConn(a.w.Infra.DB)).FindByID(ctx, parsed, pgtx.Replica)
		if findErr != nil {
			return uuid.Nil, findErr
		}
		if m != nil && m.Scope().Kind == access.ScopeProject && m.OrgID() == org && m.Actor().Kind == access.ActorUser {
			return m.Actor().ID, nil
		}
	}
	return uuid.Nil, errutil.NotFound("Membership with id %s not found", id)
}

func (a folderAccessAdapter) GroupName(ctx context.Context, id uuid.UUID) (string, error) {
	g, err := groupstore.NewPostgres(pgtx.PoolConn(a.w.Infra.DB)).FindGroupDetails(ctx, id)
	if err != nil || g == nil {
		return "", err
	}
	return g.Name, nil
}

func (a folderAccessAdapter) PermissionAuditRead(ctx context.Context, actor *auth.Identity, project string, target access.Actor, membership string) {
	event := audit.Event{Type: audit.EventTypeGetProjectIdentityPermissionAudit, Metadata: map[string]string{"targetIdentityId": target.ID.String()}}
	if target.Kind == access.ActorUser {
		event = audit.Event{Type: audit.EventTypeGetProjectMemberPermissionAudit, Metadata: audit.GetProjectMemberPermissionAuditEventMetadata{TargetUserID: target.ID.String(), MembershipID: membership}}
	}
	a.w.Services.Platform.AuditLog.Record(ctx, actor, &audit.RecordInput{ProjectID: project, Event: event})
}

func (a folderAccessAdapter) FolderGrantChanged(ctx context.Context, actor *auth.Identity, action string, g *foldermodels.Grant) error {
	r := g.Record()
	eventName, analyticsName := audit.EventTypeCreateSecretFolderAccess, telemetry.EventFolderAccessGrantCreated
	switch action {
	case "update":
		eventName, analyticsName = audit.EventTypeUpdateSecretFolderAccess, telemetry.EventFolderAccessGrantUpdated
	case "delete":
		eventName, analyticsName = audit.EventTypeDeleteSecretFolderAccess, telemetry.EventFolderAccessGrantDeleted
	}
	m := audit.CreateSecretFolderAccessEventMetadata{
		FolderAccessID: r.ID.String(), FolderID: r.Folder.ID.String(), Environment: r.Folder.Environment, SecretPath: r.Folder.Path, Permission: string(r.Role), IsPermissionRecursive: r.Recursive, IsTemporary: r.Window != nil,
	}
	id := r.Holder.ID.String()
	if r.Holder.Kind == access.ActorUser {
		m.UserID = &id
	} else {
		m.IdentityID = &id
	}
	if r.Window != nil {
		const format = "2006-01-02T15:04:05.000Z"
		mode, start, end := "relative", r.Window.Start.UTC().Format(format), r.Window.End.UTC().Format(format)
		m.TemporaryMode, m.TemporaryRange, m.TemporaryAccessStartTime, m.TemporaryAccessEndTime = &mode, &r.Window.Range, &start, &end
	}
	a.w.Services.Platform.AuditLog.Record(ctx, actor, &audit.RecordInput{ProjectID: r.ProjectID, Event: audit.Event{Type: eventName, Metadata: m}})
	Resolve[*telemetryservice.Service](a.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: analyticsName, DistinctID: telemetryservice.DistinctID(actor), OrganizationID: actor.OrgID.String(), Properties: map[string]any{
			"projectId": r.ProjectID, "actorType": string(r.Holder.Kind), "permission": r.Role, "isTemporary": r.Window != nil, "isPermissionRecursive": r.Recursive,
		},
	})
	return nil
}
