package server

import (
	"context"

	"github.com/google/uuid"

	ilhandler "github.com/infisical/api/internal/domain/platform/identitylisting/handler"
	ilmodels "github.com/infisical/api/internal/domain/platform/identitylisting/models"
	ilservice "github.com/infisical/api/internal/domain/platform/identitylisting/service"
	ilstore "github.com/infisical/api/internal/domain/platform/identitylisting/store"
	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	projectsmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	projectsstore "github.com/infisical/api/internal/domain/platform/projects/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *ilhandler.Handler
	RegisterDomain(Domain{
		Name: "platform/identitylisting",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			handler = ilhandler.New(ilservice.New(ctx, w.Logger, &ilservice.Deps{
				Store:       ilstore.NewPostgres(conn),
				Identities:  listingIdentities{projectIdentityDirectory{w}},
				Projects:    projectsstore.NewPostgres(conn),
				Permissions: orgMembersPermissions{w},
				OrgMembers:  listingOrgMembers{identityMemberships{db: w.Infra.DB}},
				Access:      listingProjectAccess{w: w, projects: projectsstore.NewPostgres(conn), members: projectMemberships{db: w.Infra.DB}},
			}))
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/identities", handler.Register)
			w.Router.Route("/api/v2/identities", handler.RegisterV2)
			w.Router.Route("/api/v2/organizations", handler.RegisterOrg)
			w.Router.Route("/api/v1/organization", handler.RegisterOrgIdentityMemberships)
		},
	})
}

// listingIdentities reads Machine Identities' facts through the same directory the project member
// listings use.
type listingIdentities struct{ dir projectIdentityDirectory }

func (l listingIdentities) Facts(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]ilmodels.Identity, error) {
	facts, err := l.dir.Facts(ctx, ids)
	if err != nil {
		return nil, err
	}
	out := make(map[uuid.UUID]ilmodels.Identity, len(facts))
	for id, f := range facts {
		out[id] = ilmodels.Identity{ID: f.ID, OrgID: f.OrgID, Name: f.Name, ProjectID: f.ProjectID, Disabled: f.Disabled, DeleteProtected: f.DeleteProtected}
	}
	return out, nil
}

func (l listingIdentities) AuthMethods(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID][]string, error) {
	details, err := l.dir.Details(ctx, ids, false, false)
	if err != nil {
		return nil, err
	}
	out := make(map[uuid.UUID][]string, len(details))
	for id, d := range details {
		out[id] = d.Methods
	}
	return out, nil
}

func (l listingIdentities) Metadata(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID][]ilmodels.Metadata, error) {
	details, err := l.dir.Details(ctx, ids, false, true)
	if err != nil {
		return nil, err
	}
	out := make(map[uuid.UUID][]ilmodels.Metadata, len(details))
	for id, d := range details {
		for _, m := range d.Metadata {
			out[id] = append(out[id], ilmodels.Metadata{ID: m.ID, Key: m.Key, Value: m.Value})
		}
	}
	return out, nil
}

func (l listingIdentities) LockedAuthMethods(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID][]string, error) {
	details, err := l.dir.Details(ctx, ids, true, false)
	if err != nil {
		return nil, err
	}
	out := make(map[uuid.UUID][]string, len(details))
	for id, d := range details {
		out[id] = d.LockedMethods
	}
	return out, nil
}

type listingOrgMembers struct{ members identityMemberships }

func (l listingOrgMembers) HasEffectiveOrgMembership(ctx context.Context, identityID, orgID uuid.UUID) (bool, error) {
	m, err := l.members.FindEffectiveOrgMembership(ctx, identityID.String(), orgID.String())
	return m != nil, err
}

type listingProjectAccess struct {
	w        *Wiring
	projects projectsstore.Store
	members  projectMemberships
}

func (a listingProjectAccess) OrgProjectIDs(ctx context.Context, orgID uuid.UUID) ([]string, error) {
	projects, _, err := a.projects.ListInOrg(ctx, orgID, projectsmodels.OrgPage{})
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(projects))
	for _, p := range projects {
		ids = append(ids, p.ID())
	}
	return ids, nil
}

func (a listingProjectAccess) ReachableProjectIDs(ctx context.Context, actor *auth.Identity) ([]string, error) {
	ids, _, err := a.members.PageReachableProjects(ctx, pmservice.ReachablePage{
		Member: projectsmodels.Member{IsUser: actor.Actor == auth.ActorTypeUser, ID: actor.ActorID},
		OrgIDs: []uuid.UUID{actor.OrgID},
	})
	return ids, err
}

func (a listingProjectAccess) ProjectRules(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error) {
	result, err := a.w.Services.Platform.Permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ProjectID: projectID, ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return nil, err
	}
	return result.Permission.Rules, nil
}
