package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/certificateprofile/models"
	"github.com/infisical/api/internal/domain/certificates/certificateprofile/service"
	cptest "github.com/infisical/api/internal/domain/certificates/certificateprofile/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeGrants struct {
	deleted []uuid.UUID
	fail    bool
}

func (g *fakeGrants) DeleteAll(_ context.Context, _ string, id uuid.UUID) error {
	if g.fail {
		return errors.New("grant delete failed")
	}
	g.deleted = append(g.deleted, id)
	return nil
}

type fakePermission struct {
	canRead bool
	hidden  map[string]bool
}

func (p *fakePermission) CanRead(context.Context, *auth.Identity, string, string) (bool, error) {
	return p.canRead, nil
}

func (p *fakePermission) AssertReadAny(context.Context, *auth.Identity, string) error {
	if !p.canRead {
		return errutil.Forbidden("denied").WithName("PermissionDenied")
	}
	return nil
}

func (p *fakePermission) ReadableFilter(context.Context, *auth.Identity, string) (func(string) bool, error) {
	return func(slug string) bool { return !p.hidden[slug] }, nil
}

type fakeAccess struct{ deny bool }

func (a *fakeAccess) AssertDelete(context.Context, *auth.Identity, string, uuid.UUID, string) error {
	if a.deny {
		return errutil.Forbidden("denied").WithName("PermissionDenied")
	}
	return nil
}

type fakeApplications struct {
	canRead  bool
	names    []string
	attached []uuid.UUID
}

func (a *fakeApplications) AttachedProfileIDs(context.Context, *auth.Identity, string, uuid.UUID) ([]uuid.UUID, error) {
	return a.attached, nil
}

func (a *fakeApplications) CanReadAnyAttached(context.Context, *auth.Identity, string, uuid.UUID) (bool, error) {
	return a.canRead, nil
}

func (a *fakeApplications) AttachedNames(context.Context, uuid.UUID) ([]string, error) {
	return a.names, nil
}

type fakeProjects struct{ orgs map[string]uuid.UUID }

func (p fakeProjects) OrgID(_ context.Context, projectID string) (*uuid.UUID, error) {
	id, ok := p.orgs[projectID]
	if !ok {
		return nil, nil
	}
	return &id, nil
}

type fakeChains struct{ fail bool }

func (c fakeChains) Decrypt(_ context.Context, _ string, encrypted []byte) (string, error) {
	if c.fail {
		return "", errors.New("bad key")
	}
	return "plain:" + string(encrypted), nil
}

type harness struct {
	svc     *service.Service
	store   *cptest.FakeStore
	perm    *fakePermission
	access  *fakeAccess
	apps    *fakeApplications
	grants  *fakeGrants
	chains  *fakeChains
	actor   *auth.Identity
	project string
	profile models.Record
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{
		store: cptest.NewFakeStore(), perm: &fakePermission{canRead: true}, access: &fakeAccess{},
		apps: &fakeApplications{}, grants: &fakeGrants{}, chains: &fakeChains{},
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}, project: uuid.NewString(),
	}
	h.store.AddProject(h.project, h.actor.OrgID)
	now := time.Now()
	h.profile = models.Record{
		ID: uuid.New(), ProjectID: h.project, PolicyID: uuid.New(), Slug: "web", EnrollmentType: models.EnrollmentAPI,
		IssuerType: models.IssuerCA, CreatedAt: now, UpdatedAt: now,
	}
	h.store.AddProfile(h.profile)
	h.svc = service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store:      h.store,
		Tx:         pgtx.NewInMemoryRunner(service.Stores{Profiles: h.store, Grants: h.grants}, h.store.Snapshot),
		Permission: h.perm, Access: h.access, Applications: h.apps,
		Projects: fakeProjects{orgs: map[string]uuid.UUID{h.project: h.actor.OrgID}},
		CAChains: h.chains, SiteURL: "https://app.example.com",
	})
	return h
}

func requireStatus(t *testing.T, err error, status int) {
	t.Helper()
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, status, e.Status)
}

func TestGet(t *testing.T) {
	t.Run("hides a profile of another org", func(t *testing.T) {
		h := newHarness(t)
		h.actor.OrgID = uuid.New()
		_, err := h.svc.Get(t.Context(), h.actor, h.profile.ID)
		requireStatus(t, err, 404)
	})

	t.Run("falls back to an attached application, then denies", func(t *testing.T) {
		h := newHarness(t)
		h.perm.canRead = false
		_, err := h.svc.Get(t.Context(), h.actor, h.profile.ID)
		requireStatus(t, err, 403)
		h.apps.canRead = true
		_, err = h.svc.Get(t.Context(), h.actor, h.profile.ID)
		require.NoError(t, err)
	})

	t.Run("resolves ACME and SCEP endpoints and the EST chain", func(t *testing.T) {
		h := newHarness(t)
		r := h.profile
		r.ID, r.Slug, r.EnrollmentType = uuid.New(), "scep", models.EnrollmentSCEP
		h.store.AddProfile(r)
		h.store.SetConfigs(r.ID, models.Details{
			SCEP: &models.SCEPConfig{ID: uuid.New(), ChallengeType: models.SCEPChallengeDynamic},
			EST:  &models.ESTConfig{ID: uuid.New(), EncryptedCAChain: []byte("chain")},
		})
		v, err := h.svc.Get(t.Context(), h.actor, r.ID)
		require.NoError(t, err)
		require.Equal(t, "https://app.example.com/scep/"+r.ID.String()+"/pkiclient.exe", v.SCEPEndpointURL)
		require.Equal(t, "https://app.example.com/scep/"+r.ID.String()+"/challenge", v.SCEPChallengeURL)
		require.Equal(t, "plain:chain", v.ESTCAChain)
		require.Empty(t, v.ACMEDirectoryURL)

		h.chains.fail = true
		v, err = h.svc.Get(t.Context(), h.actor, r.ID)
		require.NoError(t, err)
		require.Empty(t, v.ESTCAChain)

		a := h.profile
		a.ID, a.Slug, a.EnrollmentType = uuid.New(), "acme", models.EnrollmentACME
		h.store.AddProfile(a)
		h.store.SetConfigs(a.ID, models.Details{ACME: &models.ACMEConfig{ID: uuid.New()}})
		v, err = h.svc.Get(t.Context(), h.actor, a.ID)
		require.NoError(t, err)
		require.Equal(t, "https://app.example.com/api/v1/cert-manager/acme/profiles/"+a.ID.String()+"/directory", v.ACMEDirectoryURL)
	})
}

func TestList(t *testing.T) {
	h := newHarness(t)
	base := h.profile
	var ids []uuid.UUID
	for i, slug := range []string{"a", "b", "c"} {
		r := base
		r.ID, r.Slug, r.CreatedAt = uuid.New(), slug, base.CreatedAt.Add(time.Duration(i+1)*time.Second)
		h.store.AddProfile(r)
		ids = append(ids, r.ID)
	}
	h.store.SetConfigs(ids[2], models.Details{ACME: &models.ACMEConfig{ID: uuid.New()}})
	h.perm.hidden = map[string]bool{"b": true}

	page, total, err := h.svc.List(t.Context(), h.actor, service.ListInput{ProjectID: h.project, Limit: 2})
	require.NoError(t, err)
	require.Equal(t, 3, total)
	require.Equal(t, []string{"c", "a"}, []string{page[0].Profile.Slug(), page[1].Profile.Slug()})
	require.Equal(t, "https://app.example.com/api/v1/cert-manager/acme/profiles/"+ids[2].String()+"/directory", page[0].ACMEDirectoryURL)

	page, total, err = h.svc.List(t.Context(), h.actor, service.ListInput{ProjectID: h.project, Offset: 5, Limit: 2})
	require.NoError(t, err)
	require.Equal(t, 3, total)
	require.Empty(t, page)

	appID := uuid.New()
	page, total, err = h.svc.List(t.Context(), h.actor, service.ListInput{ProjectID: h.project, Limit: 20, ApplicationID: &appID})
	require.NoError(t, err)
	require.Zero(t, total)
	require.NotNil(t, page)

	h.apps.attached = []uuid.UUID{ids[1]}
	page, _, err = h.svc.List(t.Context(), h.actor, service.ListInput{ProjectID: h.project, Limit: 20, ApplicationID: &appID})
	require.NoError(t, err)
	require.Len(t, page, 1)
	require.Equal(t, "b", page[0].Profile.Slug())

	h.perm.canRead = false
	_, _, err = h.svc.List(t.Context(), h.actor, service.ListInput{ProjectID: h.project, Limit: 20})
	requireStatus(t, err, 403)
}

func TestGetBySlug(t *testing.T) {
	h := newHarness(t)
	_, err := h.svc.GetBySlug(t.Context(), h.actor, h.project, "missing")
	requireStatus(t, err, 404)
	require.Contains(t, err.Error(), "Certificate profile named 'missing' not found")

	p, err := h.svc.GetBySlug(t.Context(), h.actor, h.project, "web")
	require.NoError(t, err)
	require.Equal(t, h.profile.ID, p.ID())

	h.perm.canRead = false
	_, err = h.svc.GetBySlug(t.Context(), h.actor, h.project, "web")
	requireStatus(t, err, 403)
}

func TestDelete(t *testing.T) {
	assertKept := func(t *testing.T, h *harness) {
		t.Helper()
		p, err := h.store.FindByID(t.Context(), h.profile.ID)
		require.NoError(t, err)
		require.NotNil(t, p)
	}

	t.Run("removes the profile and its grants", func(t *testing.T) {
		h := newHarness(t)
		p, err := h.svc.Delete(t.Context(), h.actor, h.profile.ID)
		require.NoError(t, err)
		require.Equal(t, "web", p.Slug())
		require.Equal(t, []uuid.UUID{h.profile.ID}, h.grants.deleted)
		_, err = h.svc.Delete(t.Context(), h.actor, h.profile.ID)
		requireStatus(t, err, 404)
	})

	t.Run("another org's profile is not found", func(t *testing.T) {
		h := newHarness(t)
		h.actor.OrgID = uuid.New()
		_, err := h.svc.Delete(t.Context(), h.actor, h.profile.ID)
		requireStatus(t, err, 404)
		assertKept(t, h)
	})

	t.Run("requires Admin on the profile", func(t *testing.T) {
		h := newHarness(t)
		h.access.deny = true
		_, err := h.svc.Delete(t.Context(), h.actor, h.profile.ID)
		requireStatus(t, err, 403)
		assertKept(t, h)
	})

	t.Run("refuses while attached to applications", func(t *testing.T) {
		h := newHarness(t)
		h.apps.names = []string{"g", "a", "b", "a", "c", "d", "e", "f"}
		_, err := h.svc.Delete(t.Context(), h.actor, h.profile.ID)
		requireStatus(t, err, 400)
		require.Equal(t, "Cannot delete this certificate profile while it is attached to 7 applications (a, b, c, d, e, and 2 more). Detach the profile from those applications first.", err.(*errutil.Error).Message)
		assertKept(t, h)

		h.apps.names = []string{"only"}
		_, err = h.svc.Delete(t.Context(), h.actor, h.profile.ID)
		require.Contains(t, err.Error(), "attached to 1 application (only).")
	})

	t.Run("a failed grant cleanup keeps the profile", func(t *testing.T) {
		h := newHarness(t)
		h.grants.fail = true
		_, err := h.svc.Delete(t.Context(), h.actor, h.profile.ID)
		require.Error(t, err)
		assertKept(t, h)
	})
}
