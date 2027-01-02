package handler_test

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	org "github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/suborg/handler"
	"github.com/infisical/api/internal/domain/platform/suborg/models"
	"github.com/infisical/api/internal/domain/platform/suborg/service"
	"github.com/infisical/api/internal/domain/platform/suborg/store"
	suborgtest "github.com/infisical/api/internal/domain/platform/suborg/testing"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fixture struct {
	fake                      *suborgtest.FakeStore
	plan                      *license.Plan
	row                       *models.Record
	audits                    []audit.EventType
	bootErr                   error
	metered, deleted, tracked bool
}

func (f *fixture) FindSubOrganization(_ context.Context, root, id uuid.UUID) (*org.Organization, error) {
	row := f.fake.Find(id)
	if row == nil || row.RootID != root {
		return nil, nil
	}
	return org.Restore(org.Record{ID: id, RootOrgID: &root, ParentOrgID: &row.ParentID, Name: row.Name, Slug: row.Slug,
		CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}), nil
}
func (f *fixture) FindSubOrganizationBySlug(ctx context.Context, parent uuid.UUID, slug string) (*org.Organization, error) {
	if f.row == nil || f.row.ParentID != parent || f.row.Slug != slug {
		return nil, nil
	}
	return f.FindSubOrganization(ctx, f.row.RootID, f.row.ID)
}
func (*fixture) CountSubOrganizations(context.Context, uuid.UUID) (int, error) { return 0, nil }
func (f *fixture) ListSubOrganizations(ctx context.Context, q org.SubOrgQuery, _ *access.Actor) (org.SubOrgPage, error) {
	if f.row != nil {
		row, err := f.FindSubOrganization(ctx, q.RootOrgID, f.row.ID)
		if err != nil {
			return org.SubOrgPage{}, err
		}
		if row != nil {
			return org.SubOrgPage{SubOrgs: []*org.Organization{row}, TotalCount: 1}, nil
		}
	}
	return org.SubOrgPage{}, nil
}
func (f *fixture) RenameSubOrganization(ctx context.Context, id uuid.UUID, c org.SubOrgRename) (*org.Organization, error) {
	if c.Name != nil {
		f.row.Name = *c.Name
	}
	if c.Slug != nil {
		f.row.Slug = *c.Slug
	}
	return org.Restore(org.Record{ID: id, Name: f.row.Name, Slug: f.row.Slug, ParentOrgID: &f.row.ParentID, RootOrgID: &f.row.RootID}), ctx.Err()
}
func (f *fixture) GetPlan(context.Context, string) *license.Plan { return f.plan }
func (*fixture) GetResourceLimits(context.Context, string) license.ResourceLimits {
	return license.NoResourceLimits()
}
func (*fixture) GetOrgPermission(_ context.Context, actor *auth.Identity, id uuid.UUID, _ orgpermission.ActionScope) (*orgpermission.Permission, error) {
	if actor.Actor != auth.ActorTypeUser {
		return nil, errutil.Forbidden("Test permission denial")
	}
	m := access.RestoreHeldMembership(access.HeldMembershipRecord{IsActive: true, Scope: access.OrgScope(id),
		Roles: []access.RoleAssignmentRecord{{Role: orgpermission.RoleAdmin}}})
	return orgpermission.FromGrants(access.RestoreActorGrants([]access.HeldMembership{m}, nil, nil, ""), nil, false, true, time.Now())
}
func (f *fixture) Bootstrap(_ context.Context, _ *pgtx.Tx, id uuid.UUID, _ access.Actor) error {
	f.row = f.fake.Find(id)
	return f.bootErr
}
func (f *fixture) MeterCreated(context.Context, uuid.UUID) { f.metered = true }
func (*fixture) Cleanup(context.Context, uuid.UUID) error  { return nil }
func (f *fixture) EmitDeleted(context.Context, *pgtx.Tx, uuid.UUID, uuid.UUID) error {
	f.deleted = true
	return nil
}
func (f *fixture) Record(_ context.Context, _ *auth.Identity, in *audit.RecordInput) {
	f.audits = append(f.audits, in.Event.Type)
}
func (f *fixture) Created(context.Context, *auth.Identity, *models.Record) { f.tracked = true }

func setup(t *testing.T) (*fixture, *service.Service, *auth.Identity) {
	t.Helper()
	plan, err := license.RestorePlan(map[string]any{"subOrganization": true})
	require.NoError(t, err)
	f := &fixture{fake: suborgtest.NewFakeStore(), plan: plan}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Directory: f, Catalog: f, License: f, Permission: f, Provisioner: f, Deletion: f,
		Tx: pgtx.NewInMemoryRunner[store.Store](f.fake, f.fake.Snapshot),
	})
	return f, svc, &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
}

func TestCreate_RollsBackWhenBootstrapFails(t *testing.T) {
	f, svc, actor := setup(t)
	f.bootErr = errors.New("bootstrap failure")
	name := "Example team"
	_, err := svc.Create(t.Context(), actor, models.Change{Name: &name})
	require.ErrorIs(t, err, f.bootErr)
	require.Nil(t, f.fake.Find(f.row.ID))
	member, err := f.fake.HasMember(t.Context(), f.row.ID, access.Actor{Kind: access.ActorUser, ID: actor.ActorID})
	require.NoError(t, err)
	require.False(t, member)
	require.False(t, f.metered)
}

func TestRoutes_SubOrganizationLifecycle(t *testing.T) {
	f, svc, actor := setup(t)
	mux := chi.NewRouter()
	h := handler.New(svc, f, f)
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write,
		Auth: func(_ route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.Header.Get("Authorization") == "" {
						w.WriteHeader(http.StatusUnauthorized)
						return
					}
					requestActor := *actor
					if r.Header.Get("Authorization") == "denied" {
						requestActor.Actor = auth.ActorTypeIdentity
					}
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), &requestActor)))
				})
			}
		},
	}, nil)
	const prefix = "/api/v1/sub-organizations"
	r.Route(prefix, h.Register)
	request := func(method, suffix, body, token string, status int) []byte {
		t.Helper()
		req := httptest.NewRequestWithContext(t.Context(), method, prefix+suffix, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", token)
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		require.Equal(t, status, res.Code, res.Body.String())
		return res.Body.Bytes()
	}
	request(http.MethodPost, "", `{"name":"Example team"}`, "", 401)
	request(http.MethodPost, "", `{"name":"Example team"}`, "denied", 403)
	request(http.MethodPost, "", `{"name":""}`, "allowed", 422)
	require.Nil(t, f.row)
	require.JSONEq(t, `{"organizations":[],"totalCount":0}`, string(request(http.MethodGet, "", "", "allowed", 200)))
	var result struct {
		Organization struct {
			ID          uuid.UUID
			Name, Slug  string
			ParentOrgID uuid.UUID
		}
	}
	require.NoError(t, json.Unmarshal(request(http.MethodPost, "", `{"name":" Example team "}`, "allowed", 200), &result))
	require.Equal(t, "Example team", result.Organization.Name)
	require.Equal(t, "example-team", result.Organization.Slug)
	require.Equal(t, actor.OrgID, result.Organization.ParentOrgID)
	path := "/" + result.Organization.ID.String()
	require.Contains(t, string(request(http.MethodGet, "?limit=10", "", "allowed", 200)), result.Organization.ID.String())
	request(http.MethodPost, "", `{"name":"Example team"}`, "allowed", 400)
	request(http.MethodPatch, path, `{}`, "allowed", 422)
	require.Equal(t, "Example team", f.row.Name)
	request(http.MethodPatch, path, `{"name":"Renamed"}`, "allowed", 200)
	request(http.MethodPost, path+"/memberships", "", "allowed", 400)
	actor.ActorID = uuid.New()
	request(http.MethodPost, path+"/memberships", "", "allowed", 200)
	request(http.MethodDelete, path, "", "denied", 403)
	require.NotNil(t, f.fake.Find(result.Organization.ID))
	request(http.MethodDelete, path, "", "allowed", 200)
	request(http.MethodDelete, path, "", "allowed", 400)
	require.JSONEq(t, `{"organizations":[],"totalCount":0}`, string(request(http.MethodGet, "", "", "allowed", 200)))
	require.True(t, f.metered && f.deleted && f.tracked)
	require.Equal(t, []audit.EventType{audit.EventTypeCreateSubOrganization, audit.EventTypeUpdateSubOrganization,
		audit.EventTypeJoinSubOrganization, audit.EventTypeDeleteSubOrganization}, f.audits)
}
