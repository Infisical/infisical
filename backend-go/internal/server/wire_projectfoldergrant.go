package server

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accessmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/handler"
	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/service"
	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/store"
	projectservice "github.com/infisical/api/internal/domain/platform/projects/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/validate"
	"github.com/infisical/api/internal/services/secretmanager/secretfolder"
)

const ProvidedProjectFolderGrant = "platform/projectfoldergrant"

func init() {
	var h *handler.Handler
	RegisterDomain(Domain{
		Name: ProvidedProjectFolderGrant,
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := service.New(ctx, w.Logger, &service.Deps{
				Store: store.NewPostgres(conn), Permission: folderGrantPermission{w},
				Organization: folderGrantOrganization{conn}, Plan: folderGrantPlan{w},
				Folders: folderGrantFolders{folders: w.Services.SecretManager.SecretFolder, conn: conn}, Projects: folderGrantProjects{w},
				SecretCache: secretCache{db: w.Infra.DB, keyStore: w.Infra.KeyStore},
			})
			Provide(w, ProvidedProjectFolderGrant, svc)
			h = handler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) { h.Register(w.Router) },
	})
}

type folderGrantPlan struct{ w *Wiring }

func (p folderGrantPlan) HasSharing(ctx context.Context, orgID string) bool {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName).GetPlan(ctx, orgID).Has(licensemodels.FeatureCrossProjectSecretSharing)
}

// TODO(port): organizations; read the setting through Organizations instead of SQL.
type folderGrantOrganization struct{ conn pgtx.Conn }

func (o folderGrantOrganization) AllowsSharing(ctx context.Context, orgID uuid.UUID) (bool, error) {
	var allowed bool
	err := o.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT "allowCrossProjectSecretSharing" FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": orgID}).Scan(&allowed)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errutil.DatabaseErr("Failed to read organization").WithErr(err)
	}
	return allowed, nil
}

type folderGrantProjects struct{ w *Wiring }

func (p folderGrantProjects) Find(ctx context.Context, id string) (*service.Project, error) {
	found, err := Resolve[*projectservice.Service](p.w, ProvidedProjects).FindProject(ctx, id)
	if err != nil || found == nil {
		return nil, err
	}
	return &service.Project{OrgID: found.OrgID(), Slug: found.Slug()}, nil
}

const folderGrantSubject = "project-folder-grant"

// TODO(port): secrets; use Secrets Permission once it exposes getSecretsPermission.
type folderGrantPermission struct{ w *Wiring }

func (p folderGrantPermission) Authorize(ctx context.Context, actor *auth.Identity, projectID string, action service.Action, scope *service.Scope) error {
	live, err := folderGrantProjects(p).Find(ctx, projectID)
	if err != nil {
		return err
	}
	if live == nil {
		return errutil.NotFound("Project with %s not found", projectID)
	}
	result, err := p.w.Services.Platform.Permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ActorOrgID: actor.OrgID, ActorAuthMethod: actor.AuthMethod,
		ProjectID: projectID, ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		var refusal *errutil.Error
		if errors.As(err, &refusal) && refusal.Status == 403 && strings.HasPrefix(refusal.Message, "You are not a member of this project") {
			return refusal.WithName("ProjectMembershipNotFound")
		}
		return err
	}
	if action == service.Access {
		return nil
	}
	rules := result.Permission.Rules
	if _, delegated := actor.DelegatedOAuthScopes(); delegated {
		rules = casl.MustAbility(nil)
	} else {
		rules, err = p.withAdminRule(ctx, actor, projectID, rules)
		if err != nil {
			return err
		}
	}
	var fields map[string]any
	if scope != nil {
		fields = map[string]any{"environment": scope.Environment, "secretPath": scope.Path}
	}
	if err := rules.Assert(string(action), folderGrantSubject, fields); err != nil {
		var refusal *errutil.Error
		if errors.As(err, &refusal) {
			return auditlog.Denied(refusal, auditlog.Denial{Action: string(action), Subject: folderGrantSubject, SubjectFields: fields})
		}
		return err
	}
	return nil
}

func (p folderGrantPermission) withAdminRule(ctx context.Context, actor *auth.Identity, projectID string, rules *casl.Ability) (*casl.Ability, error) {
	effective, err := auth.EffectiveActor(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(effective.ID)
	if err != nil {
		return nil, errutil.InternalServer("Failed to resolve project actor").WithErr(err)
	}
	grants, err := Resolve[*accessservice.ActorGrants](p.w, ActorGrantsServiceName).GetCachedProjectGrants(
		ctx, accessmodels.Actor{Kind: accessmodels.ActorKind(effective.Kind), ID: id}, actor.OrgID, projectID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to get project grants").WithErr(err)
	}
	if !grants.HasActiveBuiltInRole(project.RoleAdmin, time.Now()) {
		return rules, nil
	}
	admin := casl.Rule{Action: []string{string(service.Read), string(service.Create), string(service.Revoke)},
		ActionIsList: true, Subject: []string{folderGrantSubject}}
	return casl.NewAbility(append([]casl.Rule{admin}, rules.Rules()...))
}

// TODO(port): secrets; use the new folder service when available.
type folderGrantFolders struct {
	folders *secretfolder.Service
	conn    pgtx.Conn
}

func (f folderGrantFolders) Find(ctx context.Context, projectID string, scope service.Scope) (uuid.UUID, error) {
	if !validate.IsValidSecretPath(scope.Path) {
		return uuid.Nil, errutil.BadRequest("Invalid secret path. Only alphanumeric characters, dashes, and underscores are allowed.")
	}
	tree, err := f.folders.LoadFolders(ctx, projectID, nil)
	if err != nil {
		return uuid.Nil, err
	}
	envID, found := tree.GetEnvIDBySlug(scope.Environment)
	if !found {
		return uuid.Nil, nil
	}
	node, found := tree.GetByPath(envID, scope.Path)
	if !found {
		return uuid.Nil, nil
	}
	return node.ID, nil
}

func (f folderGrantFolders) Locations(ctx context.Context, projectID string, ids []uuid.UUID) (map[uuid.UUID]service.Location, error) {
	rows, err := f.conn.Reader(pgtx.Replica).Query(ctx, `SELECT f.id, e.id, e.slug
		FROM secret_folders f JOIN project_environments e ON e.id = f."envId"
		WHERE f.id = ANY(@ids) AND e."projectId" = @project AND e."deleteAfter" IS NULL`,
		pgx.NamedArgs{"ids": ids, "project": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder locations").WithName("Find by secret path").WithErr(err)
	}
	type folderEnv struct {
		ID, EnvID uuid.UUID
		Slug      string
	}
	environments, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (folderEnv, error) {
		var f folderEnv
		err := row.Scan(&f.ID, &f.EnvID, &f.Slug)
		return f, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder locations").WithName("Find by secret path").WithErr(err)
	}
	locations := make(map[uuid.UUID]service.Location, len(environments))
	if len(environments) == 0 {
		return locations, nil
	}
	envIDs := make([]uuid.UUID, 0, len(environments))
	seen := make(map[uuid.UUID]bool)
	for _, e := range environments {
		if !seen[e.EnvID] {
			envIDs = append(envIDs, e.EnvID)
			seen[e.EnvID] = true
		}
	}
	tree, err := f.folders.LoadFolders(ctx, projectID, envIDs)
	if err != nil {
		return nil, err
	}
	for _, e := range environments {
		path, found := tree.GetPathByID(e.ID)
		if !found {
			continue
		}
		locations[e.ID] = service.Location{EnvironmentID: e.EnvID, Scope: service.Scope{Path: path, Environment: e.Slug}}
	}
	return locations, nil
}
