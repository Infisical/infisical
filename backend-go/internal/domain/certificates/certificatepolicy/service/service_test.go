package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"maps"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/models"
	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/service"
	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/store"
	cptest "github.com/infisical/api/internal/domain/certificates/certificatepolicy/testing"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeGrants struct {
	byPolicy map[uuid.UUID]uuid.UUID
	fail     bool
}

func (g *fakeGrants) GrantCreatorFullAccess(_ context.Context, actor *auth.Identity, _ string, policyID uuid.UUID) error {
	if g.fail {
		return errors.New("grant failed")
	}
	g.byPolicy[policyID] = actor.ActorID
	return nil
}

func (g *fakeGrants) DeleteAll(_ context.Context, _ string, policyID uuid.UUID) error {
	delete(g.byPolicy, policyID)
	return nil
}

type fakePermission struct {
	denied   map[service.ProjectAction]bool
	hidden   map[string]bool
	assertOn []string
}

func (p *fakePermission) Assert(_ context.Context, _ *auth.Identity, _ string, action service.ProjectAction, name string) error {
	p.assertOn = append(p.assertOn, string(action)+":"+name)
	if p.denied[action] {
		return errutil.Forbidden("You are not allowed to %s on certificate-policies", action).WithName("PermissionDenied")
	}
	return nil
}

func (p *fakePermission) ReadableFilter(context.Context, *auth.Identity, string) (func(string) bool, error) {
	return func(name string) bool { return !p.hidden[name] }, nil
}

type fakeAccess struct {
	denied   map[service.ResourceAction]bool
	editable []string
}

func (a *fakeAccess) Assert(_ context.Context, _ *auth.Identity, _ string, _ uuid.UUID, _ string, action service.ResourceAction) error {
	if a.denied[action] {
		return errutil.Forbidden("denied %s", action).WithName("PermissionDenied")
	}
	return nil
}

func (a *fakeAccess) EditableIDs(context.Context, *auth.Identity, string) ([]string, error) {
	return a.editable, nil
}

type fakeApplications struct{ called bool }

func (a *fakeApplications) AssertRead(context.Context, *auth.Identity, string, string) error {
	a.called = true
	return nil
}


type fakeLimits struct{ limits licensemodels.ResourceLimits }

func (l fakeLimits) GetResourceLimits(context.Context, uuid.UUID) (licensemodels.ResourceLimits, error) {
	return l.limits, nil
}

type orgs map[string]uuid.UUID

func (o orgs) OrgID(_ context.Context, projectID string) (*uuid.UUID, error) {
	id, ok := o[projectID]
	if !ok {
		return nil, nil
	}
	return &id, nil
}

type harness struct {
	svc          *service.Service
	store        *cptest.FakeStore
	grants       *fakeGrants
	permission   *fakePermission
	access       *fakeAccess
	applications *fakeApplications
	actor        *auth.Identity
	projectID    string
}

func newHarness(t *testing.T, limits licensemodels.ResourceLimits) *harness {
	t.Helper()
	h := &harness{
		store:        cptest.NewFakeStore(),
		grants:       &fakeGrants{byPolicy: map[uuid.UUID]uuid.UUID{}},
		permission:   &fakePermission{denied: map[service.ProjectAction]bool{}, hidden: map[string]bool{}},
		access:       &fakeAccess{denied: map[service.ResourceAction]bool{}},
		applications: &fakeApplications{},
		actor:        &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
		projectID:    uuid.NewString(),
	}
	h.store.AddProject(h.projectID, h.actor.OrgID)
	stores := service.Stores{Policies: h.store, Grants: h.grants}
	h.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: h.store,
		Tx: pgtx.NewInMemoryRunner(stores, func() func() {
			restorePolicies := h.store.Snapshot()
			grants := maps.Clone(h.grants.byPolicy)
			return func() { restorePolicies(); h.grants.byPolicy = grants }
		}),
		Permission:   h.permission,
		Access:       h.access,
		Applications: h.applications,
		Projects:     orgs{h.projectID: h.actor.OrgID},
		Limits:       fakeLimits{limits},
	})
	return h
}

func (h *harness) create(t *testing.T, name string) *models.Policy {
	t.Helper()
	p, err := h.svc.Create(context.Background(), h.actor, service.CreateInput{
		ProjectID: h.projectID, Name: name, Rules: models.Rules{AllowWildcardCertificates: true},
	})
	require.NoError(t, err)
	return p
}

func requireStatus(t *testing.T, err error, status int, name string) *errutil.Error {
	t.Helper()
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, status, e.Status)
	if name != "" {
		require.Equal(t, name, e.Name)
	}
	return e
}

func TestCreateGrantsTheCreatorAdminAccess(t *testing.T) {
	h := newHarness(t, licensemodels.NoResourceLimits())
	p := h.create(t, "web-servers")
	require.Equal(t, "web-servers", p.Name())
	require.Equal(t, h.actor.ActorID, h.grants.byPolicy[p.ID()])
	require.Equal(t, []string{"create:web-servers"}, h.permission.assertOn)
}

func TestCreateSuffixesATakenName(t *testing.T) {
	h := newHarness(t, licensemodels.NoResourceLimits())
	h.create(t, "web")
	second := h.create(t, "web")
	require.Regexp(t, `^web-[0-9A-Za-z]{8}$`, second.Name())
}

func TestCreateRejectionsLeaveNothingBehind(t *testing.T) {
	ctx := context.Background()
	t.Run("permission denied", func(t *testing.T) {
		h := newHarness(t, licensemodels.NoResourceLimits())
		h.permission.denied[service.ProjectCreate] = true
		_, err := h.svc.Create(ctx, h.actor, service.CreateInput{ProjectID: h.projectID, Name: "web"})
		requireStatus(t, err, 403, "PermissionDenied")
		require.Zero(t, h.store.Len())
		require.Empty(t, h.grants.byPolicy)
	})
	t.Run("missing name", func(t *testing.T) {
		h := newHarness(t, licensemodels.NoResourceLimits())
		_, err := h.svc.Create(ctx, h.actor, service.CreateInput{ProjectID: h.projectID})
		e := requireStatus(t, err, 400, "")
		require.Equal(t, "A certificate policy needs a name. Set name in the request.", e.Message)
		require.Zero(t, h.store.Len())
	})
	t.Run("grant fails", func(t *testing.T) {
		h := newHarness(t, licensemodels.NoResourceLimits())
		h.grants.fail = true
		_, err := h.svc.Create(ctx, h.actor, service.CreateInput{ProjectID: h.projectID, Name: "web"})
		require.Error(t, err)
		require.Zero(t, h.store.Len())
	})
	t.Run("org limit reached", func(t *testing.T) {
		plan, err := licensemodels.RestorePlan(map[string]any{string(licensemodels.LimitPkiCertificatePoliciesPerOrg): float64(1)})
		require.NoError(t, err)
		h := newHarness(t, licensemodels.ResourceLimitsFromPlan(plan))
		h.create(t, "first")
		_, err = h.svc.Create(ctx, h.actor, service.CreateInput{ProjectID: h.projectID, Name: "second"})
		e := requireStatus(t, err, 400, "ResourceLimitExceeded")
		require.Equal(t, "Your organization already has the maximum of 1 certificate policies. Delete policies you no longer use before creating another.", e.Message)
		require.Equal(t, 1, h.store.Len())
	})
}

func TestGet(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, licensemodels.NoResourceLimits())
	p := h.create(t, "web")

	got, err := h.svc.Get(ctx, h.actor, p.ID(), "")
	require.NoError(t, err)
	require.Equal(t, p.ID(), got.ID())

	missing := uuid.New()
	_, err = h.svc.Get(ctx, h.actor, missing, "")
	e := requireStatus(t, err, 404, "")
	require.Equal(t, "Certificate policy with ID '"+missing.String()+"' not found. List your organization's certificate policies with GET /api/v1/cert-manager/certificate-policies to find the right ID.", e.Message)

	outsider := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
	_, err = h.svc.Get(ctx, outsider, p.ID(), "")
	requireStatus(t, err, 404, "")

	_, err = h.svc.Get(ctx, h.actor, p.ID(), uuid.NewString())
	require.NoError(t, err)
	require.True(t, h.applications.called)

	h.permission.denied[service.ProjectRead] = true
	_, err = h.svc.Get(ctx, h.actor, p.ID(), "")
	requireStatus(t, err, 403, "PermissionDenied")
}

func TestListFiltersAndPaginates(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, licensemodels.NoResourceLimits())
	a, b, c := h.create(t, "alpha"), h.create(t, "beta"), h.create(t, "gamma")
	h.permission.hidden["beta"] = true

	all, total, err := h.svc.List(ctx, h.actor, service.ListInput{ProjectID: h.projectID, Limit: 20})
	require.NoError(t, err)
	require.Equal(t, 2, total)
	require.ElementsMatch(t, []uuid.UUID{a.ID(), c.ID()}, []uuid.UUID{all[0].ID(), all[1].ID()})

	page, total, err := h.svc.List(ctx, h.actor, service.ListInput{ProjectID: h.projectID, Offset: 1, Limit: 1})
	require.NoError(t, err)
	require.Equal(t, 2, total)
	require.Len(t, page, 1)

	h.access.editable = []string{b.ID().String(), c.ID().String()}
	editable, total, err := h.svc.List(ctx, h.actor, service.ListInput{ProjectID: h.projectID, Limit: 20, EditableOnly: true})
	require.NoError(t, err)
	require.Equal(t, 1, total)
	require.Equal(t, c.ID(), editable[0].ID())

	h.access.editable = nil
	_, total, err = h.svc.List(ctx, h.actor, service.ListInput{ProjectID: h.projectID, Limit: 20, EditableOnly: true})
	require.NoError(t, err)
	require.Zero(t, total)
}

func TestUpdate(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, licensemodels.NoResourceLimits())
	p := h.create(t, "web")

	description := "internal web servers"
	descriptionPtr := &description
	name := "Web Servers"
	updated, err := h.svc.Update(ctx, h.actor, p.ID(), service.UpdateInput{Name: &name, Change: models.Change{Description: descriptionPtr}})
	require.NoError(t, err)
	require.Equal(t, "web-servers", updated.Name())
	require.Equal(t, description, *updated.Description())

	t.Run("edit denied leaves the policy unchanged", func(t *testing.T) {
		h.access.denied[service.ResourceEdit] = true
		defer delete(h.access.denied, service.ResourceEdit)
		other := "other"
		_, err := h.svc.Update(ctx, h.actor, p.ID(), service.UpdateInput{Name: &other})
		requireStatus(t, err, 403, "PermissionDenied")
		stored, _ := h.store.FindByID(ctx, p.ID())
		require.Equal(t, "web-servers", stored.Name())
	})

	t.Run("autoenrollment profiles refuse algorithm changes", func(t *testing.T) {
		h.store.AddProfile(p.ID(), store.BoundProfile{ID: uuid.NewString(), Slug: "ms"}, true)
		algorithms := &models.Algorithms{Signature: []string{"RSA-SHA256"}}
		_, err := h.svc.Update(ctx, h.actor, p.ID(), service.UpdateInput{Change: models.Change{Algorithms: &algorithms}})
		requireStatus(t, err, 501, "")
		stored, _ := h.store.FindByID(ctx, p.ID())
		require.Nil(t, stored.Rules().Algorithms)
	})
}

func TestDelete(t *testing.T) {
	ctx := context.Background()

	t.Run("in use by a profile", func(t *testing.T) {
		h := newHarness(t, licensemodels.NoResourceLimits())
		p := h.create(t, "web")
		h.store.AddProfile(p.ID(), store.BoundProfile{ID: uuid.NewString(), Slug: "tls-servers"}, false)
		_, err := h.svc.Delete(ctx, h.actor, p.ID())
		e := requireStatus(t, err, 403, "")
		require.Equal(t, "Cannot delete policy 'web' as it is currently in use by the following certificate profiles: tls-servers. Please remove this policy from these profiles before deleting it.", e.Message)
		require.Equal(t, 1, h.store.Len())
		require.Contains(t, h.grants.byPolicy, p.ID())
	})

	t.Run("in use by a certificate", func(t *testing.T) {
		h := newHarness(t, licensemodels.NoResourceLimits())
		p := h.create(t, "web")
		h.store.AddCertificate(p.ID())
		_, err := h.svc.Delete(ctx, h.actor, p.ID())
		e := requireStatus(t, err, 403, "")
		require.Equal(t, "Cannot delete policy 'web' as it is currently in use by one or more certificates. Please ensure no certificates are using this policy before deleting it.", e.Message)
		require.Equal(t, 1, h.store.Len())
	})

	t.Run("delete denied", func(t *testing.T) {
		h := newHarness(t, licensemodels.NoResourceLimits())
		p := h.create(t, "web")
		h.access.denied[service.ResourceDelete] = true
		_, err := h.svc.Delete(ctx, h.actor, p.ID())
		requireStatus(t, err, 403, "PermissionDenied")
		require.Equal(t, 1, h.store.Len())
	})

	t.Run("removes the policy and its grants", func(t *testing.T) {
		h := newHarness(t, licensemodels.NoResourceLimits())
		p := h.create(t, "web")
		deleted, err := h.svc.Delete(ctx, h.actor, p.ID())
		require.NoError(t, err)
		require.Equal(t, p.ID(), deleted.ID())
		require.Zero(t, h.store.Len())
		require.Empty(t, h.grants.byPolicy)
	})
}
