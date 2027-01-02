package service_test

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/emaildomain/models"
	"github.com/infisical/api/internal/domain/platform/emaildomain/service"
	emaildomaintest "github.com/infisical/api/internal/domain/platform/emaildomain/testing"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fixture struct {
	svc                 *service.Service
	st                  *emaildomaintest.FakeStore
	actor, child, other *auth.Identity
	plan                *license.Plan
	denied              error
	txt                 []string
	dnsError            error
	requests            []string
	memberships         []uuid.UUID
	now                 time.Time
}

func (f *fixture) AssertEmailDomains(context.Context, *auth.Identity, string) error { return f.denied }
func (f *fixture) GetPlan(context.Context, string) *license.Plan                    { return f.plan }
func (f *fixture) InstancePlan() *license.Plan                                      { return f.plan }
func (f *fixture) GetResourceLimits(context.Context, string) license.ResourceLimits {
	return license.ResourceLimitsFromPlan(f.plan)
}
func (f *fixture) Exists(_ context.Context, id uuid.UUID) (bool, error) {
	return id == f.actor.OrgID || id == f.child.OrgID || id == f.other.OrgID, nil
}
func (f *fixture) ListUserOrgIDs(context.Context, uuid.UUID) ([]uuid.UUID, error) {
	return f.memberships, nil
}
func (f *fixture) LookupTXT(_ context.Context, name string) ([]string, error) {
	f.requests = append(f.requests, name)
	return f.txt, f.dnsError
}
func newFixture(t *testing.T, capLimit int) *fixture {
	t.Helper()
	root, child, other := uuid.New(), uuid.New(), uuid.New()
	f := &fixture{actor: &auth.Identity{Actor: auth.ActorTypeUser, OrgID: root, RootOrgID: root, IsSuperAdmin: true},
		child: &auth.Identity{OrgID: child, RootOrgID: root}, other: &auth.Identity{OrgID: other, RootOrgID: other},
		now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	values := map[string]any{"samlSSO": true}
	if capLimit > 0 {
		values["platformEmailDomainsPerOrgLimit"] = capLimit
	}
	var err error
	f.plan, err = license.RestorePlan(values)
	require.NoError(t, err)
	f.st = emaildomaintest.NewFakeStore(emaildomaintest.Organization{ID: root}, emaildomaintest.Organization{ID: child, Root: root}, emaildomaintest.Organization{ID: other})
	f.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{Store: f.st, Tx: f.st.Runner(), Permissions: f, Plans: f, DNS: f,
		Organizations: f, Memberships: f, Now: func() time.Time { return f.now }})
	return f
}
func nameOf(t *testing.T, err error, name string) {
	t.Helper()
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, name, e.Name)
}
func (f *fixture) create(t *testing.T, actor *auth.Identity, name string) *models.Domain {
	t.Helper()
	d, err := f.svc.Create(t.Context(), actor, name)
	require.NoError(t, err)
	return d
}

func TestCreate_ClaimRulesAndTreeCap(t *testing.T) {
	f := newFixture(t, 2)
	ctx := t.Context()
	d := f.create(t, f.actor, " MiXeD.example.COM ")
	require.Equal(t, "mixed.example.com", d.Name())
	require.Equal(t, "_infisical-verification.mixed.example.com", d.RecordName())
	require.Regexp(t, "^infisical-domain-verification=[a-f0-9]{64}$", d.TXT())
	require.Equal(t, f.now.Add(7*24*time.Hour), d.Record().ExpiresAt)
	_, err := f.svc.Create(ctx, f.actor, d.Name())
	require.ErrorContains(t, err, "already pending verification or has expired")
	_ = f.create(t, f.other, d.Name())
	_ = f.create(t, f.child, "child.example.com")
	_, err = f.svc.Create(ctx, f.actor, "cap.example.com")
	require.ErrorContains(t, err, "already have the maximum of 2 email domains")
	got, err := f.svc.List(ctx, f.actor)
	require.NoError(t, err)
	require.Equal(t, []*models.Domain{d}, got)
}

func TestCreate_RejectsBeforeClaiming(t *testing.T) {
	f := newFixture(t, 0)
	ctx := t.Context()
	f.denied = errutil.Forbidden("denied")
	_, err := f.svc.Create(ctx, f.actor, "garbage")
	require.ErrorIs(t, err, f.denied)
	f.denied = nil
	_, err = f.svc.Create(ctx, f.actor, "garbage")
	require.ErrorContains(t, err, "Invalid domain format.")
	d := f.create(t, f.actor, "one.example.com")
	f.plan, err = license.RestorePlan(map[string]any{})
	require.NoError(t, err)
	_, err = f.svc.Create(ctx, f.actor, "two.example.com")
	require.ErrorContains(t, err, "Failed to add email domain due to plan restriction.")
	domains, err := f.svc.List(ctx, f.actor)
	require.NoError(t, err)
	require.Equal(t, []*models.Domain{d}, domains)
	require.Zero(t, f.st.CountTreeCalls())
}

func TestVerify_DNSAndCompetingClaims(t *testing.T) {
	f := newFixture(t, 0)
	ctx := t.Context()
	d := f.create(t, f.actor, "same.example.com")
	other := f.create(t, f.other, d.Name())
	id := d.Record().ID
	_, err := f.svc.Verify(ctx, f.child, id)
	nameOf(t, err, "NotFound")
	require.Empty(t, f.requests)
	f.dnsError = errors.New("not found")
	_, err = f.svc.Verify(ctx, f.actor, id)
	nameOf(t, err, "EMAIL_DOMAIN_DNS_LOOKUP_FAILED")
	f.dnsError = nil
	f.txt = []string{"irrelevant"}
	_, err = f.svc.Verify(ctx, f.actor, id)
	nameOf(t, err, "EMAIL_DOMAIN_DNS_RECORD_MISMATCH")
	unchanged, err := f.st.Find(ctx, id, nil)
	require.NoError(t, err)
	require.Equal(t, d, unchanged)
	f.txt = []string{"unrelated", other.TXT()}
	verified, err := f.svc.Verify(ctx, f.other, other.Record().ID)
	require.NoError(t, err)
	require.True(t, verified.IsVerified())
	require.Equal(t, d.RecordName(), f.requests[0])
	f.txt = []string{d.TXT()}
	_, err = f.svc.Verify(ctx, f.actor, id)
	nameOf(t, err, "EMAIL_DOMAIN_ALREADY_VERIFIED")
	unchanged, err = f.st.Find(ctx, id, nil)
	require.NoError(t, err)
	require.Equal(t, d, unchanged)
	_, err = f.svc.Verify(ctx, f.other, other.Record().ID)
	nameOf(t, err, "Conflict")
	_, err = f.svc.Create(ctx, f.child, d.Name())
	require.ErrorContains(t, err, "already verified by an organization")
}

func TestVerify_ExpiresWithoutDNSAndRequiresSSO(t *testing.T) {
	f := newFixture(t, 0)
	ctx := t.Context()
	d := f.create(t, f.actor, "one.example.com")
	id := d.Record().ID
	old := f.plan
	var err error
	f.plan, err = license.RestorePlan(map[string]any{})
	require.NoError(t, err)
	_, err = f.svc.Verify(ctx, f.actor, id)
	nameOf(t, err, "EMAIL_DOMAIN_PLAN_RESTRICTED")
	prior, err := f.st.Find(ctx, id, nil)
	require.NoError(t, err)
	require.Equal(t, d, prior)
	f.plan = old
	f.now = f.now.Add(8 * 24 * time.Hour)
	for range 2 {
		_, err = f.svc.Verify(ctx, f.actor, id)
		nameOf(t, err, "EMAIL_DOMAIN_VERIFICATION_EXPIRED")
	}
	require.Empty(t, f.requests)
	rows, err := f.svc.List(ctx, f.actor)
	require.NoError(t, err)
	require.Equal(t, models.Expired, rows[0].Record().Status)
}

func TestDelete_ConcurrentDeletesKeepLastVerifiedUnderSSO(t *testing.T) {
	f := newFixture(t, 0)
	ctx := t.Context()
	f.st.SetOrganization(emaildomaintest.Organization{ID: f.actor.OrgID, SSO: true})
	var ids []uuid.UUID
	for _, name := range []string{"one.example.com", "two.example.com"} {
		d, err := f.svc.CreateAdmin(ctx, f.actor, f.actor.OrgID, name)
		require.NoError(t, err)
		ids = append(ids, d.Record().ID)
	}
	errs := make(chan error, 2)
	var work sync.WaitGroup
	for _, id := range ids {
		work.Go(func() { _, err := f.svc.Delete(ctx, f.actor, id); errs <- err })
	}
	work.Wait()
	close(errs)
	n := 0
	for err := range errs {
		if err != nil {
			require.ErrorContains(t, err, "only verified domain")
			n++
		}
	}
	require.Equal(t, 1, n)
	rows, err := f.svc.List(ctx, f.actor)
	require.NoError(t, err)
	require.Len(t, rows, 1)
	_, err = f.svc.DeleteAdmin(ctx, f.actor, rows[0].Record().ID)
	require.NoError(t, err)
}

func TestAdmin_ClaimsPendingWithoutDNSAndChecksCallerAndPlan(t *testing.T) {
	f := newFixture(t, 0)
	ctx := t.Context()
	pending := f.create(t, f.actor, "one.example.com")
	_, err := f.svc.CreateAdmin(ctx, f.other, f.actor.OrgID, pending.Name())
	require.ErrorContains(t, err, "Requires elevated super admin privileges")
	_, err = f.svc.CreateAdmin(ctx, f.actor, uuid.New(), pending.Name())
	require.ErrorContains(t, err, "Organization with ID")
	d, err := f.svc.CreateAdmin(ctx, f.actor, f.actor.OrgID, pending.Name())
	require.NoError(t, err)
	r := d.Record()
	require.Equal(t, "admin", r.Method)
	require.Len(t, r.Code, 32)
	require.True(t, d.IsVerified())
	require.Equal(t, f.now.Add(365*24*time.Hour), r.ExpiresAt)
	_, err = f.svc.CreateAdmin(ctx, f.actor, f.child.OrgID, pending.Name())
	require.ErrorContains(t, err, "already verified by an organization")
	f.plan, err = license.RestorePlan(map[string]any{})
	require.NoError(t, err)
	_, err = f.svc.CreateAdmin(ctx, f.actor, f.actor.OrgID, "no-sso.example.com")
	require.ErrorContains(t, err, "plan restriction")
	_, err = f.svc.DeleteAdmin(ctx, f.actor, uuid.New())
	nameOf(t, err, "NotFound")
	require.Empty(t, f.requests)
	rows, err := f.svc.List(ctx, f.actor)
	require.NoError(t, err)
	require.Len(t, rows, 2)
}

func TestPolicy_OnlyVerifiedDomainOwnersManageAddresses(t *testing.T) {
	f := newFixture(t, 0)
	ctx := t.Context()
	pending := f.create(t, f.actor, "pending.example.com")
	owned, err := f.svc.CreateAdmin(ctx, f.actor, f.actor.OrgID, "owned.example.com")
	require.NoError(t, err)
	f.st.SetOrganization(emaildomaintest.Organization{ID: f.actor.OrgID, SSO: true})
	list, err := f.svc.ListVerifiedDomains(ctx, f.child.OrgID, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, []string{owned.Name()}, list)
	ok, err := f.svc.HasVerifiedDomain(ctx, f.actor.OrgID)
	require.NoError(t, err)
	require.True(t, ok)
	ok, err = f.svc.HasVerifiedDomain(ctx, f.child.OrgID)
	require.NoError(t, err)
	require.False(t, ok)
	ok, err = f.svc.IsDomainSSOEnforced(ctx, " OWNED.EXAMPLE.COM ")
	require.NoError(t, err)
	require.True(t, ok)
	ok, err = f.svc.IsDomainSSOEnforced(ctx, pending.Name())
	require.NoError(t, err)
	require.False(t, ok)
	row, err := f.svc.VerifyEmailDomainOwnership(ctx, "Jane@OWNED.EXAMPLE.COM", f.actor.OrgID)
	require.NoError(t, err)
	require.Equal(t, owned, row)
	_, err = f.svc.VerifyEmailDomainOwnership(ctx, "Jane@OWNED.EXAMPLE.COM", f.other.OrgID)
	require.ErrorContains(t, err, "accepted domains")
	_, err = f.svc.VerifyEmailDomainOwnership(ctx, "Jane", f.actor.OrgID)
	require.ErrorContains(t, err, "Invalid email address")
	ok, err = f.svc.IsEmailDomainOwnedBy(ctx, "user@"+pending.Name(), f.actor.OrgID)
	require.NoError(t, err)
	require.False(t, ok)
	reason, err := f.svc.FindManagedEmailReason(ctx, uuid.New(), "user@"+owned.Name())
	require.NoError(t, err)
	require.Empty(t, reason)
	f.memberships = []uuid.UUID{f.actor.OrgID}
	reason, err = f.svc.FindManagedEmailReason(ctx, uuid.New(), "user@"+owned.Name())
	require.NoError(t, err)
	require.Contains(t, reason, "enforces SSO")
	reason, err = f.svc.FindManagedEmailReason(ctx, uuid.New(), "user@"+pending.Name())
	require.NoError(t, err)
	require.Empty(t, reason)
	f.st.SetOrganization(emaildomaintest.Organization{ID: f.actor.OrgID, SSO: true, SCIM: true})
	reason, err = f.svc.FindManagedEmailReason(ctx, uuid.New(), "user@"+owned.Name())
	require.NoError(t, err)
	require.Contains(t, reason, "SCIM is enabled")
}
