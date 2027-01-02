package server

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenses "github.com/infisical/api/internal/domain/platform/license/service"
	org "github.com/infisical/api/internal/domain/platform/organizations/models"
	perm "github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	organizations "github.com/infisical/api/internal/domain/platform/organizations/service"
	"github.com/infisical/api/internal/domain/platform/orginvite/handler"
	"github.com/infisical/api/internal/domain/platform/orginvite/models"
	"github.com/infisical/api/internal/domain/platform/orginvite/service"
	"github.com/infisical/api/internal/domain/platform/orginvite/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var h *handler.Handler
	RegisterDomain(Domain{Name: "platform/orginvite",
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			lifetime, err := time.ParseDuration(cfg.JWTSignupLifetime)
			if err != nil || lifetime <= 0 {
				lifetime = 15 * time.Minute
			}
			a := inviteAdapters{w}
			svc := service.New(ctx, w.Logger, &service.Deps{Store: store.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, store.NewPostgres), Organizations: a, Permissions: a, Plans: a, Policy: a, Mail: a,
				SiteURL: cfg.SiteURL, SMTP: cfg.IsSmtpConfigured, Cloud: cfg.IsCloud, AuthSecret: cfg.AuthSecret,
				SignupLifetime: lifetime, SaltRounds: cfg.SaltRounds})
			h = handler.New(svc, w.Services.Platform.AuditLog, a)
			return nil
		}, Mount: func(w *Wiring) { w.Router.Route("/api/v1/invite-org", h.Register) }})
}

type inviteAdapters struct{ w *Wiring }

func (a inviteAdapters) FindAnyOrganization(ctx context.Context, id uuid.UUID) (*org.Organization, error) {
	return Resolve[*organizations.Service](a.w, OrganizationsServiceName).FindAnyOrganization(ctx, id)
}
func (a inviteAdapters) GetOrgPermission(ctx context.Context, actor *auth.Identity, id uuid.UUID, scope perm.ActionScope) (*perm.Permission, error) {
	return orgMembershipPermissions(a).GetOrgPermission(ctx, actor, id, scope)
}
func (a inviteAdapters) BoundedRolePermissions(ctx context.Context, id uuid.UUID, roles []string) ([]perm.RolePermission, error) {
	return Resolve[*perm.Service](a.w, OrgPermissionServiceName).BoundedRolePermissions(ctx, id, roles)
}
func (a inviteAdapters) GrantPermissions(ctx context.Context, actor ac.Actor, name string, id uuid.UUID) ([]*casl.Ability, error) {
	return Resolve[*perm.Service](a.w, OrgPermissionServiceName).GrantPermissions(ctx, actor, name, id)
}
func (a inviteAdapters) GetPlan(ctx context.Context, id string) *license.Plan {
	return Resolve[*licenses.Service](a.w, licenseServiceName).GetPlan(ctx, id)
}
func (a inviteAdapters) GetSeatUsage(ctx context.Context, id string) (license.SeatUsage, error) {
	return Resolve[*licenses.Service](a.w, licenseServiceName).GetSeatUsage(ctx, id)
}
func (a inviteAdapters) Send(ctx context.Context, inviter *models.User, name, email, callback string) error {
	data := map[string]any{"organizationName": name, "callback_url": callback}
	if inviter != nil {
		data["inviterFirstName"] = inviter.FirstName
		data["inviterUsername"] = inviter.Email
	}
	_, err := Resolve[mail.Mailer](a.w, Mailer).SendMail(ctx, mail.Message{
		Template: mail.TemplateOrgInvite, SubjectLine: "Infisical organization invitation", Recipients: []string{email}, Substitutions: data})
	return err
}

// TODO(port): instance-config, projects.
func (a inviteAdapters) EmailLoginEnabled(ctx context.Context) (bool, error) {
	var allowed bool
	err := a.w.Infra.DB.Primary().QueryRow(ctx, `SELECT COALESCE((SELECT 'email'=ANY("enabledLoginMethods") FROM super_admin LIMIT 1),true)`).Scan(&allowed)
	if err != nil {
		return false, errutil.DatabaseErr("Read instance login policy").WithErr(err)
	}
	return allowed, nil
}

// TODO(port): user-federation.
func (a inviteAdapters) SSOSettings(ctx context.Context, orgID uuid.UUID) (enforced, adminBypass bool, err error) {
	err = a.w.Infra.DB.Primary().QueryRow(ctx, `SELECT COALESCE("authEnforced",false),COALESCE("bypassOrgAuthEnabled",false)
	FROM organizations WHERE id=@org`, pgx.NamedArgs{"org": orgID}).Scan(&enforced, &adminBypass)
	if err != nil {
		return false, false, errutil.DatabaseErr("FindOrgSsoSettings").WithErr(err)
	}
	return enforced, adminBypass, nil
}
func (a inviteAdapters) Projects(ctx context.Context, orgID uuid.UUID, ids []string) ([]models.Project, error) {
	rows, err := a.w.Infra.DB.Primary().Query(ctx, `SELECT id,name FROM projects WHERE "orgId"=@org AND id=ANY(@ids)`, pgx.NamedArgs{"org": orgID, "ids": ids})
	if err != nil {
		return nil, errutil.DatabaseErr("Find invitation projects").WithErr(err)
	}
	projects, err := pgx.CollectRows(rows, pgx.RowToStructByPos[models.Project])
	if err != nil {
		return nil, errutil.DatabaseErr("Find invitation projects").WithErr(err)
	}
	return projects, nil
}
func (a inviteAdapters) Check(ctx context.Context, bucket, key string) error {
	cfg := a.w.Infra.Config
	if !cfg.IsProductionMode || !cfg.IsCloud {
		return nil
	}
	count, err := a.w.Infra.KeyStore.IncrementByWithFixedExpiry(ctx, "orginvite:smtp:"+bucket+":"+key, 1, 40*time.Second)
	if err != nil {
		return errutil.InternalServer("Failed to check invitation rate limit").WithErr(err)
	}
	if count > 2 {
		return errutil.RateLimit("Rate limit exceeded. Please try again in 40 seconds")
	}
	return nil
}
