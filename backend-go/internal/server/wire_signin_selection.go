package server

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	auditlog "github.com/infisical/api/internal/platform/audit"

	inappmodels "github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	inappservice "github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	signinmodels "github.com/infisical/api/internal/domain/platform/signin/models"
	signinservice "github.com/infisical/api/internal/domain/platform/signin/service"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/auth/apiauth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg"
)

// TODO(port): organizations, access-control, user-federation. Until their services are on the base
// branch, organization selection reads and writes their tables directly.
type selectionOrgs struct {
	db            pg.DB
	authenticator *apiauth.ApiAuthenticator
	policies      apiauth.OrgPolicyStore
}

func newSelectionOrgs(db pg.DB, authenticator *apiauth.ApiAuthenticator) selectionOrgs {
	return selectionOrgs{db: db, authenticator: authenticator, policies: apiauth.NewPostgresOrgPolicyStore(db)}
}

func (o selectionOrgs) FindOrg(ctx context.Context, orgID string) (*signinservice.SelectedOrg, error) {
	var (
		org       signinservice.SelectedOrg
		rootOrgID sql.Null[string]
	)
	err := o.db.Replica().QueryRow(ctx, `SELECT id::text, name, "rootOrgId"::text FROM organizations WHERE id = @id`,
		pgx.NamedArgs{"id": orgID}).Scan(&org.ID, &org.Name, &rootOrgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent organization is not an error
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization").WithErrf("selectionOrgs.FindOrg(orgId=%s): %w", orgID, err)
	}
	// A root organization is its own root.
	org.RootOrgID = org.ID
	if rootOrgID.Valid {
		org.RootOrgID = rootOrgID.V
	}
	return &org, nil
}

func (o selectionOrgs) findMembership(ctx context.Context, userID, orgID string, followGroups bool) (*signinservice.OrgMembership, error) {
	var (
		membership signinservice.OrgMembership
		status     sql.Null[string]
	)
	// The user's own row decides before a group's.
	err := o.db.Replica().QueryRow(ctx, `
		SELECT membership."isActive", membership.status
		FROM memberships membership
		WHERE membership.scope = 'organization'
		  AND membership."scopeOrgId" = @orgId
		  AND (
			membership."actorUserId" = @userId
			OR (@followGroups AND membership."actorGroupId" IN (
				SELECT ugm."groupId" FROM user_group_membership ugm WHERE ugm."userId" = @userId
			))
		  )
		ORDER BY (membership."actorUserId" IS NULL), membership.id
		LIMIT 1`,
		pgx.NamedArgs{"userId": userID, "orgId": orgID, "followGroups": followGroups}).Scan(&membership.IsActive, &status)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent membership is not an error
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization membership").
			WithErrf("selectionOrgs.findMembership(userId=%s, orgId=%s): %w", userID, orgID, err)
	}
	membership.IsAccepted = !status.Valid || status.V == "accepted"
	return &membership, nil
}

func (o selectionOrgs) FindEffectiveMembership(ctx context.Context, userID, orgID string) (*signinservice.OrgMembership, error) {
	return o.findMembership(ctx, userID, orgID, true)
}

func (o selectionOrgs) FindDirectMembership(ctx context.Context, userID, orgID string) (*signinservice.OrgMembership, error) {
	return o.findMembership(ctx, userID, orgID, false)
}

func (o selectionOrgs) AssertSsoSession(ctx context.Context, user *usermodels.User, session signinservice.SelectionSession, rootOrgID string) error {
	userID, err := uuid.Parse(user.ID())
	if err != nil {
		return errutil.Unauthorized("Invalid token").WithErr(err)
	}
	orgID, err := uuid.Parse(rootOrgID)
	if err != nil {
		return errutil.Unauthorized("Invalid token").WithErr(err)
	}
	rec := user.Record()
	principal := &auth.Identity{
		AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser, ActorID: userID,
		AuthMethod: auth.ActorAuthMethod(session.AuthMethod), Username: rec.Username,
	}
	if rec.Email != nil {
		principal.Email = *rec.Email
	}
	if session.IssuingRootOrgID != "" {
		if principal.SessionRootOrgID, err = uuid.Parse(session.IssuingRootOrgID); err != nil {
			return errutil.Unauthorized("Invalid token").WithErr(err)
		}
	}
	_, err = o.authenticator.ForSession(ctx, principal, orgID)
	return err
}

func (o selectionOrgs) FindRootOrgSettings(ctx context.Context, rootOrgID string) (*signinservice.RootOrgSettings, error) {
	var (
		settings                                         = signinservice.RootOrgSettings{}
		authEnforced, googleEnforced, bypass, enforceMfa sql.Null[bool]
		ssoMfaTrust                                      sql.Null[string]
	)
	err := o.db.Replica().QueryRow(ctx, `
		SELECT "authEnforced", "googleSsoAuthEnforced", "bypassOrgAuthEnabled", "enforceMfa", "ssoMfaTrust"::text,
		       COALESCE("allowedMfaMethods"::text[], '{}')
		FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": rootOrgID}).
		Scan(&authEnforced, &googleEnforced, &bypass, &enforceMfa, &ssoMfaTrust, &settings.Mfa.AllowedMfaMethods)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent organization is not an error
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization").WithErrf("selectionOrgs.FindRootOrgSettings(orgId=%s): %w", rootOrgID, err)
	}
	settings.Sso = signinmodels.SsoPolicy{
		RootOrgID: rootOrgID, AuthEnforced: authEnforced.V, GoogleSsoAuthEnforced: googleEnforced.V, BypassOrgAuthEnabled: bypass.V,
	}
	settings.Mfa.OrgID, settings.Mfa.EnforceMfa, settings.Mfa.SsoMfaTrust = rootOrgID, enforceMfa.V, ssoMfaTrust.V
	return &settings, nil
}

func (o selectionOrgs) CanBypassSso(ctx context.Context, userID, rootOrgID string) (bool, error) {
	user, err := uuid.Parse(userID)
	if err != nil {
		return false, errutil.Unauthorized("Invalid token").WithErr(err)
	}
	org, err := uuid.Parse(rootOrgID)
	if err != nil {
		return false, errutil.Unauthorized("Invalid token").WithErr(err)
	}
	canBypass, err := o.policies.CanBypassSso(ctx, user, org)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load organization roles").
			WithErrf("selectionOrgs.CanBypassSso(userId=%s, rootOrgId=%s): %w", userID, rootOrgID, err)
	}
	return canBypass, nil
}

func (o selectionOrgs) RecordGoogleSsoLogin(ctx context.Context, rootOrgID string) error {
	_, err := o.db.Primary().Exec(ctx, `UPDATE organizations SET "googleSsoAuthLastUsed" = now() WHERE id = @id`,
		pgx.NamedArgs{"id": rootOrgID})
	if err != nil {
		return errutil.DatabaseErr("Failed to record Google SSO login").WithErrf("selectionOrgs.RecordGoogleSsoLogin(orgId=%s): %w", rootOrgID, err)
	}
	return nil
}

func (o selectionOrgs) AcceptInvitation(ctx context.Context, userID, orgID string) error {
	_, err := o.db.Primary().Exec(ctx, `
		UPDATE memberships SET status = 'accepted'
		WHERE "actorUserId" = @userId AND "scopeOrgId" = @orgId AND scope = 'organization'`,
		pgx.NamedArgs{"userId": userID, "orgId": orgID})
	if err != nil {
		return errutil.DatabaseErr("Accept user invitation").WithErrf("selectionOrgs.AcceptInvitation(userId=%s, orgId=%s): %w", userID, orgID, err)
	}
	return nil
}

type signInNotices struct {
	db            pg.DB
	logger        *slog.Logger
	siteURL       string
	mailer        mail.Mailer
	notifications *inappservice.Service
}

func (n signInNotices) NewDevice(ctx context.Context, notice signinservice.SignInNotice) error {
	err := n.notifications.CreateUserNotifications(ctx, []inappservice.CreateInput{{
		UserID: notice.User.ID(),
		Type:   inappmodels.TypeLoginFromNewDevice,
		Title:  "Login From New Device",
		Body:   "A new device with IP **" + notice.IP + "** and User Agent **" + notice.UserAgent + "** has logged into your account.",
	}})
	if err != nil {
		return err
	}
	email := notice.User.Record().Email
	if email == nil || *email == "" {
		return nil
	}
	_, err = n.mailer.SendMail(ctx, mail.Message{
		Template:    mail.TemplateNewDeviceJoin,
		SubjectLine: "Successful login from new device",
		Recipients:  []string{*email},
		Substitutions: map[string]any{
			"email": *email, "timestamp": time.Now().Format("Mon Jan 02 2006 15:04:05 GMT-0700 (MST)"), "ip": notice.IP, "userAgent": notice.UserAgent,
		},
	})
	if err != nil {
		n.logger.ErrorContext(ctx, "Failed to send new device login email", "error", err)
	}
	return nil
}

type orgAdmin struct {
	ID    string
	Email string
}

// TODO(port): access-control. The organization's other admins are the users whose own membership holds the admin role.
func (n signInNotices) listOtherAdmins(ctx context.Context, orgID, userID string) ([]orgAdmin, error) {
	rows, err := n.db.Replica().Query(ctx, `
		SELECT DISTINCT u.id::text, COALESCE(u.email, '')
		FROM memberships m
		JOIN membership_roles r ON r."membershipId" = m.id
		JOIN users u ON u.id = m."actorUserId"
		WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId AND r.role = 'admin' AND m."actorUserId" <> @userId`,
		pgx.NamedArgs{"orgId": orgID, "userId": userID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization admins").WithErrf("signInNotices.listOtherAdmins(orgId=%s): %w", orgID, err)
	}
	admins, err := pgx.CollectRows(rows, pgx.RowToStructByPos[orgAdmin])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization admins").WithErrf("signInNotices.listOtherAdmins(orgId=%s): %w", orgID, err)
	}
	return admins, nil
}

func (n signInNotices) SsoBypass(ctx context.Context, notice signinservice.SignInNotice) error {
	admins, err := n.listOtherAdmins(ctx, notice.OrganizationID, notice.User.ID())
	if err != nil {
		return err
	}
	var (
		emails        []string
		notifications []inappservice.CreateInput
	)
	userEmail := ""
	if email := notice.User.Record().Email; email != nil {
		userEmail = *email
	}
	for _, admin := range admins {
		if admin.Email != "" {
			emails = append(emails, admin.Email)
		}
		notifications = append(notifications, inappservice.CreateInput{
			UserID: admin.ID, OrgID: notice.OrganizationID,
			Type:  inappmodels.TypeAdminSSOBypass,
			Title: "Security Alert: SSO Bypass",
			Body:  "The organization member **" + userEmail + "** has bypassed enforced SSO login.",
		})
	}
	if len(emails) == 0 {
		return nil
	}
	if err := n.notifications.CreateUserNotifications(ctx, notifications); err != nil {
		return err
	}
	siteURL := n.siteURL
	if siteURL == "" {
		siteURL = "https://app.infisical.com"
	}
	_, err = n.mailer.SendMail(ctx, mail.Message{
		Template:    mail.TemplateOrgAdminBreakglassAccess,
		SubjectLine: "Security Alert: SSO Bypass",
		Recipients:  emails,
		Substitutions: map[string]any{
			"email": userEmail, "timestamp": time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
			"ip": notice.IP, "userAgent": notice.UserAgent,
			"siteUrl": strings.TrimSuffix(siteURL, "/"), "orgId": notice.OrganizationID,
		},
	})
	if err != nil {
		n.logger.ErrorContext(ctx, "Failed to send SSO bypass alert email", "error", err)
	}
	return nil
}

type selectionAudits struct {
	audit  *auditlog.Service
	logger *slog.Logger
}

type selectionAuditMetadata struct {
	OrganizationID     string `json:"organizationId"`
	OrganizationName   string `json:"organizationName"`
	RootOrganizationID string `json:"rootOrganizationId,omitempty"`
	MfaSatisfiedBy     string `json:"mfaSatisfiedBy,omitempty"`
}

func (a selectionAudits) Record(ctx context.Context, audit signinservice.SelectionAudit) {
	rec := audit.User.Record()
	actor := auditlog.UserActorMetadata{Email: rec.Email, Username: rec.Username, UserID: rec.ID, AuthMethod: string(audit.AuthMethod)}
	metadata := selectionAuditMetadata{OrganizationID: audit.Org.ID, OrganizationName: audit.Org.Name}
	var event auditlog.Event
	switch audit.Kind {
	case signinservice.AuditOrganizationSelected:
		metadata.MfaSatisfiedBy = string(audit.MfaSatisfiedBy)
		event = auditlog.Event{Type: auditlog.EventTypeSelectOrganization, Metadata: metadata}
	case signinservice.AuditSubOrganizationSelected:
		metadata.RootOrganizationID, metadata.MfaSatisfiedBy = audit.Org.RootOrgID, string(audit.MfaSatisfiedBy)
		event = auditlog.Event{Type: auditlog.EventTypeSelectSubOrganization, Metadata: metadata}
	case signinservice.AuditSelectionRefused:
		event = auditlog.Event{Type: auditlog.EventTypeSelectOrganizationRefused, Metadata: metadata}
	case signinservice.AuditSsoBypassed:
		actor.AuthMethod = ""
		event = auditlog.Event{Type: auditlog.EventTypeOrgAdminBypassSso, Metadata: struct{}{}}
	}
	err := a.audit.RecordResolved(ctx, &auditlog.ResolvedInput{
		OrgID: audit.Org.ID, Event: event,
		Actor:     auditlog.Actor{Type: auditlog.ActorTypeUser, Metadata: actor},
		IPAddress: audit.IP, UserAgent: audit.UserAgent,
	})
	if err != nil {
		a.logger.ErrorContext(ctx, "Failed to record organization selection audit log", "error", err, "orgId", audit.Org.ID)
	}
}
