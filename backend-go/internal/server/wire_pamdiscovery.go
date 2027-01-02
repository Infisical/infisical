package server

import (
	"context"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"

	discoveryhandler "github.com/infisical/api/internal/domain/pam/discovery/handler"
	discoveryservice "github.com/infisical/api/internal/domain/pam/discovery/service"
	discoverystore "github.com/infisical/api/internal/domain/pam/discovery/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/projectid"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *discoveryhandler.Handler
	RegisterDomain(Domain{
		Name: "pam/discovery",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := discoveryservice.New(ctx, w.Logger, &discoveryservice.Deps{
				Store:      discoverystore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission: pamProductPermission{w.Services.Platform.Permission},
			})
			Provide(w, "pam/discovery", svc)
			handler = discoveryhandler.New(svc, pamDiscoveryAudit{w.Services.Platform.AuditLog}, pamProjectMiddleware(w))
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pam/discovery-sources", handler.Register)
		},
	})
}

// pamProjectMiddleware resolves the organization's PAM project for PAM routes.
// TODO(port): pam-core — the TS resolver creates the project on first use; until pam-core is ported this only
// finds one that already exists.
func pamProjectMiddleware(w *Wiring) func(http.Handler) http.Handler {
	return projectid.InjectPAM(existingPAMProject{w.Infra.DB}, httpx.NewErrorWriter(w.Logger).Write)
}

type existingPAMProject struct{ db pg.DB }

func (p existingPAMProject) Resolve(ctx context.Context, orgID string) (string, error) {
	var id string
	err := p.db.Primary().QueryRow(ctx,
		`SELECT id FROM projects WHERE "orgId" = $1 AND type = 'pam' ORDER BY "createdAt" ASC LIMIT 1`, orgID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.NotFound("PAM project for organization with ID '%s' not found", orgID)
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to resolve PAM project").WithErrf("existingPAMProject.Resolve(org=%s): %w", orgID, err)
	}
	return id, nil
}

// pamProductPermission checks PAM product membership. PamProductRole.Admin is stored as the "admin" project role.
type pamProductPermission struct{ permission *permission.Service }

func (p pamProductPermission) IsProductAdmin(ctx context.Context, actor *auth.Identity, projectID string) (bool, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypePAM,
	})
	if err != nil {
		return false, err
	}
	return result.HasRole("admin"), nil
}

type pamDiscoveryAudit struct{ audit *auditlog.Service }

func (a pamDiscoveryAudit) RecordSourceDeleted(ctx context.Context, actor *auth.Identity, event discoveryhandler.AuditEvent) error {
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{
		ProjectID: event.ProjectID,
		Event: auditlog.Event{
			Type: auditlog.EventTypePamDiscoverySourceDelete,
			Metadata: auditlog.PamDiscoverySourceDeleteEventMetadata{
				SourceID: event.SourceID.String(), DiscoveryType: string(event.DiscoveryType),
			},
		},
	})
}
