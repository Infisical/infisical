package server

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	proxiedhandler "github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/handler"
	proxiedservice "github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/service"
	proxiedstore "github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *proxiedhandler.Handler
	RegisterDomain(Domain{
		Name: "secretsmanager/proxiedservice",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := proxiedservice.New(ctx, w.Logger, &proxiedservice.Deps{
				Store: proxiedstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) proxiedservice.Stores {
					return proxiedservice.Stores{Services: proxiedstore.NewPostgres(c)}
				}),
				Permission:     proxiedPermission{w.Services.Platform.Permission},
				License:        proxiedLicense{w},
				Folders:        proxiedFolders{w.Infra.DB},
				Projects:       proxiedProjects{w.Infra.DB},
				Secrets:        proxiedSecrets{},
				DynamicSecrets: proxiedDynamicSecrets{w.Infra.DB},
				UsageDebounce:  w.Infra.KeyStore,
			})
			Provide(w, "secretsmanager/proxiedservice", svc)
			handler = proxiedhandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/proxied-services", handler.Register)
		},
	})
}

type proxiedPermission struct{ permission *permission.Service }

func (p proxiedPermission) ProjectAbility(ctx context.Context, actor *auth.Identity, projectID string) (proxiedservice.Ability, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		// TODO(port): permission-engine — TS names this denial; the shared service does not yet.
		var denied *errutil.Error
		if errors.As(err, &denied) && strings.HasPrefix(denied.Message, "You are not a member of this project") {
			return nil, denied.WithName("ProjectMembershipNotFound")
		}
		return nil, err
	}
	return proxiedAbility{result.Permission.Rules}, nil
}

type proxiedAbility struct{ rules *casl.Ability }

func folderFields(environment, secretPath string) map[string]any {
	return map[string]any{"environment": environment, "secretPath": secretPath}
}

func leaseFields(environment, secretPath string, dynamicSecret *proxiedservice.DynamicSecret) map[string]any {
	metadata := make([]map[string]any, len(dynamicSecret.Metadata))
	for i, m := range dynamicSecret.Metadata {
		metadata[i] = map[string]any{"key": m.Key, "value": m.Value}
	}
	fields := folderFields(environment, secretPath)
	fields["metadata"] = metadata
	return fields
}

func (a proxiedAbility) Can(action proxiedservice.Action, environment, secretPath string) bool {
	return a.rules.Can(string(action), project.SubProxiedServices, folderFields(environment, secretPath))
}

func (a proxiedAbility) Assert(action proxiedservice.Action, environment, secretPath string) error {
	return a.rules.Assert(string(action), project.SubProxiedServices, folderFields(environment, secretPath))
}

func (a proxiedAbility) CanLease(environment, secretPath string, dynamicSecret *proxiedservice.DynamicSecret) bool {
	return a.rules.Can(project.DynamicSecretActionLease.Name(), project.SubDynamicSecrets, leaseFields(environment, secretPath, dynamicSecret))
}

func (a proxiedAbility) AssertLease(environment, secretPath string, dynamicSecret *proxiedservice.DynamicSecret) error {
	return a.rules.Assert(project.DynamicSecretActionLease.Name(), project.SubDynamicSecrets, leaseFields(environment, secretPath, dynamicSecret))
}

type proxiedLicense struct{ w *Wiring }

func (l proxiedLicense) HasFeature(ctx context.Context, orgID string, feature licensemodels.PlanFeature) bool {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetPlan(ctx, orgID).Has(feature)
}

// proxiedFolders walks secret_folders directly.
// TODO(port): secret-folder — use the folder service once it is on the new layout.
type proxiedFolders struct{ db pg.DB }

func (f proxiedFolders) FindByPath(ctx context.Context, projectID, environment, secretPath string) (string, bool, error) {
	var folderID string
	err := f.db.Replica().QueryRow(ctx, `
		SELECT f.id::text FROM secret_folders f
		JOIN project_environments e ON e.id = f."envId"
		WHERE e."projectId" = @projectId AND e.slug = @environment AND e."deleteAfter" IS NULL
		  AND f."parentId" IS NULL AND f."isReserved" = false`,
		pgx.NamedArgs{"projectId": projectID, "environment": environment}).Scan(&folderID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errutil.DatabaseErr("Failed to find folder").WithErrf("proxiedFolders.FindByPath: %w", err)
	}
	for _, segment := range strings.Split(strings.Trim(secretPath, "/"), "/") {
		if segment == "" {
			continue
		}
		err := f.db.Replica().QueryRow(ctx,
			`SELECT id::text FROM secret_folders WHERE "parentId" = @parentId AND name = @name AND "isReserved" = false`,
			pgx.NamedArgs{"parentId": folderID, "name": segment}).Scan(&folderID)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", false, nil
		}
		if err != nil {
			return "", false, errutil.DatabaseErr("Failed to find folder").WithErrf("proxiedFolders.FindByPath: %w", err)
		}
	}
	return folderID, true, nil
}

func (f proxiedFolders) PathOf(ctx context.Context, projectID, folderID string) (string, bool, error) {
	var path *string
	err := f.db.Replica().QueryRow(ctx, `
		WITH RECURSIVE up AS (
			SELECT f.id, f."parentId", f.name, 0 AS depth FROM secret_folders f
			JOIN project_environments e ON e.id = f."envId"
			WHERE f.id = @folderId AND e."projectId" = @projectId
			UNION ALL
			SELECT p.id, p."parentId", p.name, up.depth + 1 FROM secret_folders p JOIN up ON p.id = up."parentId"
		)
		SELECT '/' || COALESCE(string_agg(name, '/' ORDER BY depth DESC) FILTER (WHERE "parentId" IS NOT NULL), '')
		FROM up HAVING count(*) > 0`,
		pgx.NamedArgs{"folderId": folderID, "projectId": projectID}).Scan(&path)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && path == nil) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errutil.DatabaseErr("Failed to resolve folder path").WithErrf("proxiedFolders.PathOf: %w", err)
	}
	return *path, true, nil
}

// TODO(port): projects — read the slug through the project service.
type proxiedProjects struct{ db pg.DB }

func (p proxiedProjects) Slug(ctx context.Context, projectID string) (string, bool, error) {
	var slug string
	err := p.db.Replica().QueryRow(ctx, `SELECT slug FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).Scan(&slug)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errutil.DatabaseErr("Failed to find project").WithErrf("proxiedProjects.Slug: %w", err)
	}
	return slug, true, nil
}

// proxiedSecrets refuses rather than guesses: deciding which values the actor can read needs the
// secrets service (read-value permission, imports, reference expansion).
// TODO(port): secrets — call its getSecrets equivalent.
type proxiedSecrets struct{}

func (proxiedSecrets) Unreadable(context.Context, *auth.Identity, proxiedservice.SecretQuery) ([]string, []string, error) {
	return nil, nil, errutil.NotImplemented("Updating a proxied service that uses static secrets is not available yet")
}

// TODO(port): dynamic-secret — read through the dynamic secret service.
type proxiedDynamicSecrets struct{ db pg.DB }

func (d proxiedDynamicSecrets) FindByNames(ctx context.Context, folderID string, names []string) ([]proxiedservice.DynamicSecret, error) {
	rows, err := d.db.Replica().Query(ctx, `
		SELECT ds.name, ds.type, m.key, m.value
		FROM dynamic_secrets ds
		LEFT JOIN resource_metadata m ON m."dynamicSecretId" = ds.id
		WHERE ds."folderId" = @folderId AND ds.name = ANY(@names)
		ORDER BY ds.name`,
		pgx.NamedArgs{"folderId": folderID, "names": names})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find dynamic secrets").WithErrf("proxiedDynamicSecrets.FindByNames: %w", err)
	}
	defer rows.Close()
	var found []proxiedservice.DynamicSecret
	for rows.Next() {
		var name, provider string
		var key, value *string
		if err := rows.Scan(&name, &provider, &key, &value); err != nil {
			return nil, errutil.DatabaseErr("Failed to find dynamic secrets").WithErrf("proxiedDynamicSecrets.FindByNames: %w", err)
		}
		if len(found) == 0 || found[len(found)-1].Name != name {
			found = append(found, proxiedservice.DynamicSecret{Name: name, Provider: provider})
		}
		if key != nil {
			m := proxiedservice.Metadata{Key: *key}
			if value != nil {
				m.Value = *value
			}
			last := &found[len(found)-1]
			last.Metadata = append(last.Metadata, m)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to find dynamic secrets").WithErrf("proxiedDynamicSecrets.FindByNames: %w", err)
	}
	return found, nil
}
