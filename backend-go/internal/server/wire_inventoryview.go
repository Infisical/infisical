package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	ivhandler "github.com/infisical/api/internal/domain/certificates/inventoryview/handler"
	ivservice "github.com/infisical/api/internal/domain/certificates/inventoryview/service"
	ivstore "github.com/infisical/api/internal/domain/certificates/inventoryview/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *ivhandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/inventoryview",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := ivservice.New(ctx, w.Logger, &ivservice.Deps{
				Store:        ivstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission:   inventoryViewPermission{w.Services.Platform.Permission},
				Applications: inventoryViewApplications{pgtx.PoolConn(w.Infra.DB)},
			})
			handler = ivhandler.New(svc, certManagerProjects{w}, projectAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager", handler.Register)
		},
	})
}

type inventoryViewPermission struct{ permission *permission.Service }

func (p inventoryViewPermission) AssertInventoryViews(ctx context.Context, actor *auth.Identity, projectID string, action ivservice.Action) error {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	if err != nil {
		return err
	}
	caslAction := project.CertificateInventoryViewsActionRead
	switch action {
	case ivservice.ActionRead:
	case ivservice.ActionCreate:
		caslAction = project.CertificateInventoryViewsActionCreate
	case ivservice.ActionEdit:
		caslAction = project.CertificateInventoryViewsActionEdit
	case ivservice.ActionDelete:
		caslAction = project.CertificateInventoryViewsActionDelete
	}
	if !gocasl.Can(result.Permission.Ability, caslAction, project.CertificateInventoryViewsSubject{}) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubCertificateInventoryViews).WithName("PermissionDenied")
	}
	return nil
}

// TODO(port): pki-applications — application permissions are not ported; views scoped to an application answer 501.
type inventoryViewApplications struct{ conn pgtx.Conn }

func (inventoryViewApplications) AssertInventoryViews(context.Context, *auth.Identity, string, uuid.UUID, ivservice.Action) error {
	return errutil.NotImplemented("Certificate inventory views of an application are not supported yet.")
}

func (a inventoryViewApplications) Name(ctx context.Context, applicationID uuid.UUID) (*string, error) {
	var name string
	err := a.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT name FROM pki_applications WHERE id = $1`, applicationID).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find application").WithErrf("inventoryViewApplications.Name: %w", err)
	}
	return &name, nil
}
