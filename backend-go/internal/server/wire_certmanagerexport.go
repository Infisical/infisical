package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	cmehandler "github.com/infisical/api/internal/domain/certificates/certmanagerexport/handler"
	cmeservice "github.com/infisical/api/internal/domain/certificates/certmanagerexport/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *cmehandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/certmanagerexport",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := cmeservice.New(ctx, w.Logger, &cmeservice.Deps{
				Orgs:     certManagerExportOrgs{perm: certManagerOrgPermission{w}, conn: conn},
				Projects: certManagerExportProjects{conn},
			})
			handler = cmehandler.New(svc, projectAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager", handler.Register)
		},
	})
}

// TODO(port): platform/organizations — the org row is read directly until the org service exposes it.
type certManagerExportOrgs struct {
	perm certManagerOrgPermission
	conn pgtx.Conn
}

func (o certManagerExportOrgs) IsOrgAdmin(ctx context.Context, actor *auth.Identity) (bool, error) {
	perm, err := o.perm.permission(ctx, actor)
	if err != nil {
		return false, err
	}
	return perm.HasRole("admin"), nil
}

func (o certManagerExportOrgs) ActiveCertManagerProjectID(ctx context.Context, orgID uuid.UUID) (*string, bool, error) {
	var projectID *string
	err := o.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT "defaultCertManagerProjectId" FROM organizations WHERE id = $1`, orgID).Scan(&projectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, errutil.DatabaseErr("Failed to find organization").WithErrf("certManagerExportOrgs: %w", err)
	}
	return projectID, true, nil
}

type certManagerExportProjects struct{ conn pgtx.Conn }

func (p certManagerExportProjects) FindProject(ctx context.Context, projectID string) (*cmeservice.Project, error) {
	var orgID uuid.UUID
	var projectType string
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT "orgId", type FROM projects WHERE id = $1`, projectID).Scan(&orgID, &projectType)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project").WithErrf("certManagerExportProjects: %w", err)
	}
	return &cmeservice.Project{OrgID: orgID, IsCertManager: projectType == "cert-manager"}, nil
}
