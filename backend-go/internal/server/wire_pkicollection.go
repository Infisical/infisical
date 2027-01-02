package server

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/pkicollection/handler"
	pcservice "github.com/infisical/api/internal/domain/certificates/pkicollection/service"
	pcstore "github.com/infisical/api/internal/domain/certificates/pkicollection/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/gocasl"
)

func init() {
	var h *handler.Handler
	RegisterDomain(Domain{
		Name: "certificates/pkicollection",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			st := pcstore.NewPostgres(conn)
			svc := pcservice.New(ctx, w.Logger, &pcservice.Deps{
				Store: st,
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) pcservice.Stores {
					return pcservice.Stores{Collections: pcstore.NewPostgres(c), Certificates: pkiCollectionCertificates{c}}
				}),
				Permission:   pkiCollectionPermission{w.Services.Platform.Permission},
				CAs:          pkiCollectionCAs{conn},
				Certificates: pkiCollectionCertificates{conn},
			})
			h = handler.New(svc, certManagerProjects{w}, projectAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pki", h.Register)
		},
	})
}

type pkiCollectionPermission struct{ permission *permission.Service }

func (p pkiCollectionPermission) Assert(ctx context.Context, actor *auth.Identity, projectID string, action pcservice.Action) error {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	if err != nil {
		return err
	}
	var caslAction gocasl.ActionFor[project.PkiCollectionsSubject]
	switch action {
	case pcservice.ActionRead:
		caslAction = project.PkiCollectionsActionRead
	case pcservice.ActionCreate:
		caslAction = project.PkiCollectionsActionCreate
	case pcservice.ActionEdit:
		caslAction = project.PkiCollectionsActionEdit
	case pcservice.ActionDelete:
		caslAction = project.PkiCollectionsActionDelete
	}
	if !gocasl.Can(result.Permission.Ability, caslAction, project.PkiCollectionsSubject{}) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubPkiCollections).WithName("PermissionDenied")
	}
	return nil
}

// TODO(port): ca-internal — read the CA table directly until its service exposes a project-scoped lookup.
type pkiCollectionCAs struct{ conn pgtx.Conn }

func (c pkiCollectionCAs) ExistsInProject(ctx context.Context, projectID string, caID uuid.UUID) (bool, error) {
	var exists bool
	if err := c.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM certificate_authorities WHERE id = $1 AND "projectId" = $2)`, caID, projectID).Scan(&exists); err != nil {
		return false, errutil.DatabaseErr("Failed to find CA").WithErrf("pkiCollectionCAs: %w", err)
	}
	return exists, nil
}

// TODO(port): certificates-core — read the certificates table directly until its service exposes these lookups.
type pkiCollectionCertificates struct{ conn pgtx.Conn }

func scanCollectionCertificate(row pgx.Row) (*pcservice.Certificate, error) {
	var friendlyName, commonName, serialNumber string
	var deletedAt *time.Time
	err := row.Scan(&friendlyName, &commonName, &serialNumber, &deletedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find certificate").WithErrf("pkiCollectionCertificates: %w", err)
	}
	name := friendlyName
	if name == "" {
		name = commonName
	}
	if name == "" {
		name = serialNumber
	}
	return &pcservice.Certificate{DisplayName: name, DeletedAt: deletedAt}, nil
}

func (c pkiCollectionCertificates) FindInProject(ctx context.Context, projectID string, certID uuid.UUID) (*pcservice.Certificate, error) {
	return scanCollectionCertificate(c.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT "friendlyName", "commonName", "serialNumber", "deletedAt" FROM certificates WHERE id = $1 AND "projectId" = $2`, certID, projectID))
}

func (c pkiCollectionCertificates) FindForShare(ctx context.Context, certID uuid.UUID) (*pcservice.Certificate, error) {
	return scanCollectionCertificate(c.conn.Writer().QueryRow(ctx,
		`SELECT "friendlyName", "commonName", "serialNumber", "deletedAt" FROM certificates WHERE id = $1 FOR SHARE`, certID))
}
