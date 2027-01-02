package server

import (
	"context"
	"errors"

	kmipservice "github.com/infisical/api/internal/domain/kms/kmip/service"
	kmipserverhandler "github.com/infisical/api/internal/domain/kms/kmipserver/handler"
	kmipserverservice "github.com/infisical/api/internal/domain/kms/kmipserver/service"
	kmipserverstore "github.com/infisical/api/internal/domain/kms/kmipserver/store"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	ramodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	raservice "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *kmipserverhandler.Handler
	RegisterDomain(Domain{
		Name: "kms/kmipserver",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := kmipserverservice.New(ctx, w.Logger, &kmipserverservice.Deps{
				Store: kmipserverstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) kmipserverservice.Stores {
					return kmipserverservice.Stores{Servers: kmipserverstore.NewPostgres(conn)}
				}),
				Permission:   kmipServerPermission{kmipOrgRules{orgAuditLogRules{w.Services.Platform.Permission}}},
				ResourceAuth: kmipServerResourceAuth{w},
			})
			handler = kmipserverhandler.New(svc, kmipServerCertificates{w}, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/kmip/servers", handler.Register)
		},
	})
}

// TODO(port): org-permission. Replace with the organization permission service once it is ported.
type kmipServerPermission struct{ rules kmipOrgRules }

func (p kmipServerPermission) AssertKmipServer(ctx context.Context, actor *auth.Identity, action kmipserverservice.Action) error {
	return p.rules.assert(ctx, actor, string(action), "kmip-server")
}

// kmipOrgRules checks an organization permission on a KMIP subject. A refusal lists the rules
// that apply to the action and subject, as the TS org permission does: built-in roles hold either
// every KMIP permission (admin) or none, so only custom roles and privileges contribute rules.
// TODO(port): org-permission. Replace with the organization permission service once it is ported.
type kmipOrgRules struct{ rules orgAuditLogRules }

func (k kmipOrgRules) assert(ctx context.Context, actor *auth.Identity, action, subject string) error {
	err := k.rules.assert(ctx, actor, action, subject)
	var denied *auditlog.DeniedError
	if !errors.As(err, &denied) {
		return err
	}
	roles, rolesErr := k.rules.roles(ctx, actor)
	if rolesErr != nil {
		return rolesErr
	}
	if refusal := orgRefusalWithRules(roles, action, subject); refusal != nil {
		return auditlog.Denied(refusal, denied.Denial)
	}
	return err
}

// orgRefusalWithRules is the 403 for a refused org check, its details listing the custom rules that
// apply to action on subject. It is nil when the rules cannot be read.
func orgRefusalWithRules(roles []orgRole, action, subject string) *errutil.Error {
	var rules []casl.Rule
	for _, role := range roles {
		if role.Permissions == nil {
			continue
		}
		unpacked, err := casl.UnpackRules([]byte(*role.Permissions))
		if err != nil {
			continue
		}
		rules = append(rules, unpacked...)
	}
	ability, err := casl.NewAbility(rules)
	if err != nil {
		return nil
	}
	var refusal *errutil.Error
	if !errors.As(ability.Assert(action, subject, nil), &refusal) {
		return nil
	}
	return refusal
}

// kmipServerCertificates resolves the KMIP service per call, so the two domains build in any order.
type kmipServerCertificates struct{ w *Wiring }

func (c kmipServerCertificates) RegisterServer(ctx context.Context, actor *auth.Identity, in kmipservice.RegisterServerInput) (*kmipservice.ServerRegistration, error) {
	return Resolve[*kmipservice.Service](c.w, KmipServiceName).RegisterServer(ctx, actor, in)
}

// kmipServerResourceAuth resolves Resource Auth per call, for the same reason. The three methods
// taking a transaction join it.
type kmipServerResourceAuth struct{ w *Wiring }

func (r kmipServerResourceAuth) svc() *raservice.Service {
	return Resolve[*raservice.Service](r.w, "platform/resourceauth")
}

func (r kmipServerResourceAuth) Bind(ctx context.Context, tx *pgtx.Tx, resource ramodels.ResourceRef, authMethod *raservice.BindInput) error {
	return r.svc().Within(tx).Bind(ctx, resource, authMethod)
}

func (r kmipServerResourceAuth) ConsumeEnrollmentToken(ctx context.Context, tx *pgtx.Tx, enrollmentTokenID string) error {
	return r.svc().Within(tx).ConsumeEnrollmentToken(ctx, enrollmentTokenID)
}

func (r kmipServerResourceAuth) DropPendingTokens(ctx context.Context, tx *pgtx.Tx, resource ramodels.ResourceRef) error {
	return r.svc().Within(tx).DropPendingTokens(ctx, resource)
}

func (r kmipServerResourceAuth) GetView(ctx context.Context, resource ramodels.ResourceRef, orgID, legacyIdentityID string, from pgtx.ReadFrom) (*raservice.AuthMethodView, error) {
	return r.svc().GetView(ctx, resource, orgID, legacyIdentityID, from)
}

func (r kmipServerResourceAuth) FindMethod(ctx context.Context, resource ramodels.ResourceRef) (ramodels.MethodType, error) {
	return r.svc().FindMethod(ctx, resource)
}

func (r kmipServerResourceAuth) SetMethod(ctx context.Context, in *raservice.SetMethodParams) (*raservice.AuthMethodView, error) {
	return r.svc().SetMethod(ctx, in)
}

func (r kmipServerResourceAuth) CanRevoke(ctx context.Context, resource ramodels.ResourceRef, tokenVersion int, legacyIdentityID string) (bool, error) {
	return r.svc().CanRevoke(ctx, resource, tokenVersion, legacyIdentityID)
}

func (r kmipServerResourceAuth) MintEnrollmentToken(ctx context.Context, resource ramodels.ResourceRef, orgID string) (*raservice.MintedEnrollmentToken, error) {
	return r.svc().MintEnrollmentToken(ctx, resource, orgID)
}

func (r kmipServerResourceAuth) IssueAccessToken(resource ramodels.ResourceRef, orgID string, tokenVersion int) (string, error) {
	return r.svc().IssueAccessToken(resource, orgID, tokenVersion)
}

func (r kmipServerResourceAuth) VerifyAws(ctx context.Context, target raservice.LoginTarget, request awssts.SignedRequest) (*raservice.AwsLogin, error) {
	return r.svc().VerifyAws(ctx, target, request)
}

func (r kmipServerResourceAuth) VerifyEnrollmentToken(ctx context.Context, token string, expected ramodels.ResourceType) (*raservice.VerifiedEnrollmentToken, error) {
	return r.svc().VerifyEnrollmentToken(ctx, token, expected)
}
