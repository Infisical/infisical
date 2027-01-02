package server

import (
	"context"

	cmihandler "github.com/infisical/api/internal/domain/certificates/certmanagerinstance/handler"
	cmiservice "github.com/infisical/api/internal/domain/certificates/certmanagerinstance/service"
	cmistore "github.com/infisical/api/internal/domain/certificates/certmanagerinstance/store"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// CertManagerInstanceName is the name other Certificate Manager domains Resolve the project resolver under.
const CertManagerInstanceName = "certificates/certmanagerinstance"

func init() {
	var handler *cmihandler.Handler
	RegisterDomain(Domain{
		Name: CertManagerInstanceName,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := cmiservice.New(ctx, w.Logger, &cmiservice.Deps{
				Store:      cmistore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission: certManagerOrgPermission{w},
			})
			Provide(w, CertManagerInstanceName, svc)
			handler = cmihandler.New(svc, orgAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager", handler.Register)
		},
	})
}

// certManagerOrgPermission resolves the org permission service per call because services other domains
// provide are not available while this domain is built.
type certManagerOrgPermission struct{ w *Wiring }

func (p certManagerOrgPermission) permission(ctx context.Context, actor *auth.Identity) (*orgpermission.Permission, error) {
	return Resolve[*orgpermission.Service](p.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
}

func (p certManagerOrgPermission) Load(ctx context.Context, actor *auth.Identity) error {
	_, err := p.permission(ctx, actor)
	return err
}

func (p certManagerOrgPermission) Assert(ctx context.Context, actor *auth.Identity, action cmiservice.Action) error {
	perm, err := p.permission(ctx, actor)
	if err != nil {
		return err
	}
	return perm.Assert(string(action), orgpermission.SubjectCertManager, nil)
}

type orgAudit struct{ audit *auditlog.Service }

func (a orgAudit) Record(ctx context.Context, actor *auth.Identity, event auditlog.Event) error {
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: event})
}
