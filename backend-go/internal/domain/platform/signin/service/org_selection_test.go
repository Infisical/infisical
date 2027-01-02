package service_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	mfamodels "github.com/infisical/api/internal/domain/platform/mfa/models"
	mfaservice "github.com/infisical/api/internal/domain/platform/mfa/service"
	"github.com/infisical/api/internal/domain/platform/signin/models"
	"github.com/infisical/api/internal/domain/platform/signin/service"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	useraccounttest "github.com/infisical/api/internal/domain/platform/useraccount/testing"
	sessionservice "github.com/infisical/api/internal/domain/platform/usersession/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	rootOrgID = "root-org"
	subOrgID  = "sub-org"
)

type fakeSelectionOrgs struct {
	orgs        map[string]service.SelectedOrg
	effective   map[string]service.OrgMembership
	direct      map[string]service.OrgMembership
	settings    service.RootOrgSettings
	ssoRefusal  error
	canBypass   bool
	googleLogin []string
	accepted    []string
}

func (f *fakeSelectionOrgs) FindOrg(_ context.Context, orgID string) (*service.SelectedOrg, error) {
	org, ok := f.orgs[orgID]
	if !ok {
		return nil, nil
	}
	return &org, nil
}

func (f *fakeSelectionOrgs) FindEffectiveMembership(_ context.Context, _, orgID string) (*service.OrgMembership, error) {
	membership, ok := f.effective[orgID]
	if !ok {
		return nil, nil
	}
	return &membership, nil
}

func (f *fakeSelectionOrgs) FindDirectMembership(_ context.Context, _, orgID string) (*service.OrgMembership, error) {
	membership, ok := f.direct[orgID]
	if !ok {
		return nil, nil
	}
	return &membership, nil
}

func (f *fakeSelectionOrgs) AssertSsoSession(context.Context, *usermodels.User, service.SelectionSession, string) error {
	return f.ssoRefusal
}

func (f *fakeSelectionOrgs) FindRootOrgSettings(context.Context, string) (*service.RootOrgSettings, error) {
	return &f.settings, nil
}

func (f *fakeSelectionOrgs) CanBypassSso(context.Context, string, string) (bool, error) {
	return f.canBypass, nil
}

func (f *fakeSelectionOrgs) RecordGoogleSsoLogin(_ context.Context, rootOrgID string) error {
	f.googleLogin = append(f.googleLogin, rootOrgID)
	return nil
}

func (f *fakeSelectionOrgs) AcceptInvitation(_ context.Context, _, orgID string) error {
	f.accepted = append(f.accepted, orgID)
	return nil
}

type fakeNotices struct {
	newDevices []service.SignInNotice
	bypasses   []service.SignInNotice
}

func (f *fakeNotices) NewDevice(_ context.Context, notice service.SignInNotice) error {
	f.newDevices = append(f.newDevices, notice)
	return nil
}

func (f *fakeNotices) SsoBypass(_ context.Context, notice service.SignInNotice) error {
	f.bypasses = append(f.bypasses, notice)
	return nil
}

type fakeAudits struct{ recorded []service.SelectionAudit }

func (f *fakeAudits) Record(_ context.Context, audit service.SelectionAudit) {
	f.recorded = append(f.recorded, audit)
}

func (f *fakeAudits) kinds() []service.SelectionAuditKind {
	kinds := make([]service.SelectionAuditKind, 0, len(f.recorded))
	for _, audit := range f.recorded {
		kinds = append(kinds, audit.Kind)
	}
	return kinds
}

type selectionHarness struct {
	svc      *service.Service
	users    *useraccounttest.FakeStore
	orgs     *fakeSelectionOrgs
	sessions *fakeSessions
	notices  *fakeNotices
	audits   *fakeAudits
	mfa      *fakeMfa
	userID   string
	now      time.Time
}

func newSelectionHarness(t *testing.T) *selectionHarness {
	t.Helper()
	active := service.OrgMembership{IsActive: true, IsAccepted: true}
	h := &selectionHarness{
		users: useraccounttest.NewFakeStore(), sessions: &fakeSessions{}, notices: &fakeNotices{}, audits: &fakeAudits{}, mfa: &fakeMfa{},
		userID: uuid.NewString(), now: time.Date(2026, 1, 2, 12, 0, 0, 0, time.UTC),
		orgs: &fakeSelectionOrgs{
			orgs: map[string]service.SelectedOrg{
				rootOrgID: {ID: rootOrgID, Name: "Root", RootOrgID: rootOrgID},
				subOrgID:  {ID: subOrgID, Name: "Sub", RootOrgID: rootOrgID},
			},
			effective: map[string]service.OrgMembership{rootOrgID: active, subOrgID: active},
			direct:    map[string]service.OrgMembership{rootOrgID: active},
			settings: service.RootOrgSettings{
				Sso: models.SsoPolicy{RootOrgID: rootOrgID}, Mfa: mfamodels.Policy{OrgID: rootOrgID},
			},
		},
	}
	h.users.Seed(usermodels.Record{
		ID: h.userID, Username: email, Email: ptr(email), IsAccepted: ptr(true),
		AuthMethods: []usermodels.AuthMethod{usermodels.AuthMethodEmail},
	}, usermodels.KeyMaterial{})
	h.svc = service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{
		Users: h.users, Sessions: h.sessions, Orgs: fakeOrgs{}, InstanceConfig: &fakeInstanceConfig{},
		Captcha: &service.Captcha{Verifier: &fakeCaptcha{}},
		Selection: service.SelectionDeps{
			Users: h.users, Orgs: h.orgs, Sessions: h.sessions, Notices: h.notices, Audits: h.audits, Mfa: h.mfa,
			Now: func() time.Time { return h.now },
		},
	})
	return h
}

func (h *selectionHarness) input(orgID string) service.SelectOrganizationInput {
	return service.SelectOrganizationInput{
		UserAgent: "browser", IP: "10.0.0.1", OrganizationID: orgID, UserID: h.userID, AuthMethod: usermodels.AuthMethodEmail,
	}
}

func (h *selectionHarness) changeUser(t *testing.T, apply func(rec *usermodels.Record)) {
	t.Helper()
	rec := h.user(t).Record()
	apply(&rec)
	h.users.Seed(rec, usermodels.KeyMaterial{})
}

func (h *selectionHarness) user(t *testing.T) *usermodels.User {
	t.Helper()
	user, err := h.users.FindByID(context.Background(), h.userID, pgtx.Primary)
	require.NoError(t, err)
	return user
}

// requireNothingHappened asserts a refused selection left no trace.
type fakeMfa struct {
	challenged []mfaservice.SignInChallengeInput
}

func (f *fakeMfa) IssueSignInChallenge(_ context.Context, in mfaservice.SignInChallengeInput) (string, mfamodels.Method, error) {
	f.challenged = append(f.challenged, in)
	return "mfa-token", mfamodels.MethodTOTP, nil
}

func TestSelectOrganizationAnswersWithAnMfaChallengeWhenRequired(t *testing.T) {
	h := newSelectionHarness(t)
	h.orgs.settings.Mfa.EnforceMfa = true
	in := h.input(rootOrgID)
	in.IssuingRootOrgID = "issuer"

	selection, err := h.svc.SelectOrganization(context.Background(), in)
	require.NoError(t, err)
	require.Equal(t, "mfa-token", selection.Mfa)
	require.Equal(t, mfamodels.MethodTOTP, selection.MfaMethod)
	require.Empty(t, selection.Access)
	require.Len(t, h.mfa.challenged, 1)
	require.Equal(t, rootOrgID, h.mfa.challenged[0].RootOrgID)
	require.Equal(t, "issuer", h.mfa.challenged[0].IssuingRootOrgID)
	h.requireNothingHappened(t)
	require.Empty(t, h.audits.recorded)
}

func (h *selectionHarness) requireNothingHappened(t *testing.T) {
	t.Helper()
	require.Empty(t, h.sessions.issued)
	require.Empty(t, h.notices.newDevices)
	require.Empty(t, h.notices.bypasses)
	require.Empty(t, h.orgs.accepted)
	require.Empty(t, h.user(t).Record().Devices)
}

func requireSelectionRefused(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, status, apiErr.Status)
	require.Equal(t, name, apiErr.Name)
	require.Equal(t, message, apiErr.Message)
}

func TestSelectOrganization(t *testing.T) {
	ctx := context.Background()

	t.Run("selecting a root organization issues its tokens and records the device once", func(t *testing.T) {
		h := newSelectionHarness(t)

		selection, err := h.svc.SelectOrganization(ctx, h.input(rootOrgID))
		require.NoError(t, err)
		require.Equal(t, "access", selection.Access)
		require.Equal(t, "refresh", selection.Refresh)
		require.Equal(t, []sessionservice.IssueUserTokensInput{{
			UserID: h.userID, IP: "10.0.0.1", UserAgent: "browser", AuthMethod: "email", OrganizationID: rootOrgID,
		}}, h.sessions.issued)
		require.JSONEq(t, `[{"ip":"10.0.0.1","userAgent":"browser"}]`, string(h.user(t).Record().Devices))
		require.Len(t, h.notices.newDevices, 1)
		require.Equal(t, []service.SelectionAuditKind{service.AuditOrganizationSelected}, h.audits.kinds())
		require.Equal(t, mfamodels.NotRequired, h.audits.recorded[0].MfaSatisfiedBy)
		require.Empty(t, h.orgs.accepted)
		require.Empty(t, h.orgs.googleLogin)

		_, err = h.svc.SelectOrganization(ctx, h.input(rootOrgID))
		require.NoError(t, err)
		require.Len(t, h.notices.newDevices, 1, "a known device is not announced again")
	})

	t.Run("selecting a sub-organization scopes the tokens to its root", func(t *testing.T) {
		h := newSelectionHarness(t)

		_, err := h.svc.SelectOrganization(ctx, h.input(subOrgID))
		require.NoError(t, err)
		require.Equal(t, rootOrgID, h.sessions.issued[0].OrganizationID)
		require.Equal(t, subOrgID, h.sessions.issued[0].SubOrganizationID)
		require.Equal(t, []service.SelectionAuditKind{service.AuditSubOrganizationSelected}, h.audits.kinds())
	})

	t.Run("signing in to an organization accepts its invitation", func(t *testing.T) {
		h := newSelectionHarness(t)
		h.orgs.effective[rootOrgID] = service.OrgMembership{IsActive: true}

		_, err := h.svc.SelectOrganization(ctx, h.input(rootOrgID))
		require.NoError(t, err)
		require.Equal(t, []string{rootOrgID}, h.orgs.accepted)
	})

	t.Run("a Google session records the organization's Google SSO use", func(t *testing.T) {
		h := newSelectionHarness(t)
		h.orgs.settings.Sso.GoogleSsoAuthEnforced = true
		in := h.input(rootOrgID)
		in.AuthMethod = usermodels.AuthMethodGoogle

		_, err := h.svc.SelectOrganization(ctx, in)
		require.NoError(t, err)
		require.Equal(t, []string{rootOrgID}, h.orgs.googleLogin)
		require.Empty(t, h.notices.bypasses)
	})

	t.Run("signing in past enforced SSO is audited and the admins are told", func(t *testing.T) {
		h := newSelectionHarness(t)
		h.orgs.settings.Sso = models.SsoPolicy{RootOrgID: rootOrgID, GoogleSsoAuthEnforced: true, BypassOrgAuthEnabled: true}
		h.orgs.canBypass = true

		_, err := h.svc.SelectOrganization(ctx, h.input(rootOrgID))
		require.NoError(t, err)
		require.Equal(t, []service.SelectionAuditKind{service.AuditSsoBypassed, service.AuditOrganizationSelected}, h.audits.kinds())
		require.Len(t, h.notices.bypasses, 1)
		require.Equal(t, rootOrgID, h.notices.bypasses[0].OrganizationID)
	})

	t.Run("a session that already proved MFA is let in", func(t *testing.T) {
		h := newSelectionHarness(t)
		h.orgs.settings.Mfa.EnforceMfa = true
		in := h.input(rootOrgID)
		in.ActorRootOrgID, in.IsMfaVerified, in.MfaMethod = rootOrgID, true, "email"

		_, err := h.svc.SelectOrganization(ctx, in)
		require.NoError(t, err)
		require.True(t, h.sessions.issued[0].IsMfaVerified)
		require.Equal(t, "email", h.sessions.issued[0].MfaMethod)
		require.Equal(t, mfamodels.SatisfiedByInfisical, h.audits.recorded[0].MfaSatisfiedBy)
	})

	refusals := []struct {
		name    string
		arrange func(h *selectionHarness, in *service.SelectOrganizationInput)
		status  int
		errName string
		message string
	}{
		{
			"a request without a user agent", func(_ *selectionHarness, in *service.SelectOrganizationInput) { in.UserAgent = "" },
			401, "User-Agent header is required", "You are not allowed to access this resource",
		},
		{
			"a user who never completed their account",
			func(h *selectionHarness, _ *service.SelectOrganizationInput) {
				h.changeUser(t, func(rec *usermodels.Record) { rec.IsAccepted = ptr(false) })
			},
			400, "Find user from token", "User not found",
		},
		{
			"a user outside the organization",
			func(h *selectionHarness, _ *service.SelectOrganizationInput) { delete(h.orgs.effective, rootOrgID) },
			403, "ForbiddenError", "User does not have access to the organization with ID " + rootOrgID,
		},
		{
			"a deactivated member",
			func(h *selectionHarness, _ *service.SelectOrganizationInput) {
				h.orgs.effective[rootOrgID] = service.OrgMembership{IsAccepted: true}
			},
			403, "ForbiddenError", "User organization membership is inactive",
		},
		{
			"a sub-organization member without a root membership",
			func(h *selectionHarness, in *service.SelectOrganizationInput) {
				in.OrganizationID = subOrgID
				delete(h.orgs.direct, rootOrgID)
			},
			403, "ForbiddenError", "User does not have access to the root organization",
		},
		{
			"a sub-organization member deactivated in the root",
			func(h *selectionHarness, in *service.SelectOrganizationInput) {
				in.OrganizationID = subOrgID
				h.orgs.direct[rootOrgID] = service.OrgMembership{IsAccepted: true}
			},
			403, "ForbiddenError", "User organization membership is inactive",
		},
		{
			"a session the organization's SSO enforcement refuses",
			func(h *selectionHarness, _ *service.SelectOrganizationInput) {
				h.orgs.ssoRefusal = errutil.Forbidden("Organization authentication is enforced.")
			},
			403, "ForbiddenError", "Organization authentication is enforced.",
		},
		{
			"a password session where Google SSO is enforced",
			func(h *selectionHarness, _ *service.SelectOrganizationInput) {
				h.orgs.settings.Sso = models.SsoPolicy{RootOrgID: rootOrgID, GoogleSsoAuthEnforced: true, BypassOrgAuthEnabled: true}
			},
			403, "ForbiddenError", "Google SSO is enforced for this organization. Please use Google SSO to login.",
		},
		{
			"a locked user who would have to pass MFA",
			func(h *selectionHarness, _ *service.SelectOrganizationInput) {
				h.orgs.settings.Mfa.EnforceMfa = true
				h.changeUser(t, func(rec *usermodels.Record) { rec.TemporaryLockDateEnd = ptr(h.now.Add(90 * time.Second)) })
			},
			403, "UserLocked",
			"User is temporary locked due to multiple failed login attempts. Try again after 2 minutes. You can also reset your password now to proceed.",
		},
	}
	for _, tc := range refusals {
		t.Run("refuses "+tc.name, func(t *testing.T) {
			h := newSelectionHarness(t)
			in := h.input(rootOrgID)
			tc.arrange(h, &in)

			_, err := h.svc.SelectOrganization(ctx, in)
			requireSelectionRefused(t, err, tc.status, tc.errName, tc.message)
			h.requireNothingHappened(t)
			require.Empty(t, h.audits.recorded)
		})
	}

	t.Run("a session from another organization's identity provider is refused and audited", func(t *testing.T) {
		h := newSelectionHarness(t)
		h.orgs.ssoRefusal = errutil.Forbidden("This organization requires its own SSO.").WithName(service.ForeignSsoSessionErrorName)

		_, err := h.svc.SelectOrganization(ctx, h.input(rootOrgID))
		requireSelectionRefused(t, err, 403, "ForeignSsoSession", "This organization requires its own SSO.")
		h.requireNothingHappened(t)
		require.Equal(t, []service.SelectionAuditKind{service.AuditSelectionRefused}, h.audits.kinds())
	})
}
