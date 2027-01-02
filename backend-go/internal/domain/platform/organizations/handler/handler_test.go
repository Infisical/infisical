package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/organizations/handler"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/organizations/service"
	"github.com/infisical/api/internal/domain/platform/organizations/store"
	organizationstest "github.com/infisical/api/internal/domain/platform/organizations/testing"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type lifecycleDeps struct {
	created     int
	auditEvents []audit.Event
	plan        *license.Plan
	adminID     uuid.UUID
}

func (*lifecycleDeps) CheckCreatorLimit(context.Context, *pgtx.Tx, uuid.UUID) error    { return nil }
func (*lifecycleDeps) Provision(context.Context, *pgtx.Tx, uuid.UUID, uuid.UUID) error { return nil }
func (*lifecycleDeps) OrganizationCreated(context.Context, uuid.UUID)                  {}
func (d *lifecycleDeps) RecordOrganizationCreated(context.Context, *auth.Identity, uuid.UUID, string) {
	d.created++
}
func (d *lifecycleDeps) GetOrgPermission(_ context.Context, _ *auth.Identity, id uuid.UUID, _ orgpermission.ActionScope) (*orgpermission.Permission, error) {
	if id == d.adminID {
		membership := accesscontrol.RestoreHeldMembership(accesscontrol.HeldMembershipRecord{
			IsActive: true, Scope: accesscontrol.OrgScope(id),
			Roles: []accesscontrol.RoleAssignmentRecord{{Role: orgpermission.RoleAdmin}},
		})
		grants := accesscontrol.RestoreActorGrants([]accesscontrol.HeldMembership{membership}, nil, nil, "")
		return orgpermission.FromGrants(grants, nil, false, true, time.Now())
	}
	return nil, errutil.Forbidden("Test permission denial")
}

func (d *lifecycleDeps) GetPlan(context.Context, string) *license.Plan { return d.plan }

func (d *lifecycleDeps) Record(_ context.Context, _ *auth.Identity, in *audit.RecordInput) {
	d.auditEvents = append(d.auditEvents, in.Event)
}

func TestLifecycleRoutes(t *testing.T) {
	fake := organizationstest.NewFakeStore()
	plan, err := license.RestorePlan(map[string]any{})
	require.NoError(t, err)
	deps := &lifecycleDeps{adminID: fake.Add(organizationstest.Seed{Name: "Before"}), plan: plan}
	svc := service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: fake, Provisioner: deps, Permission: deps, Plans: deps,
		Tx: pgtx.NewInMemoryRunner[store.Store](fake, func() func() { return func() {} }),
	})
	h := handler.New(handler.Deps{Service: svc, CreatedEvents: deps, Audit: deps})
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: deps.adminID}
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write, Auth: func(_ route.AuthSpec) func(http.Handler) http.Handler {
		return func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), actor)))
			})
		}
	}}, nil)
	r.Route("/api/v1/organization", h.Register)
	r.Route("/api/v2/organizations", h.RegisterV2)

	request := func(method, path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(context.Background(), method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer test")
		req.Header.Set("User-Agent", "test")
		out := httptest.NewRecorder()
		mux.ServeHTTP(out, req)
		return out
	}
	for _, prefix := range []string{"/api/v1/organization", "/api/v2/organizations"} {
		out := request(http.MethodPost, prefix, `{"name":"  My Org  "}`)
		require.Equal(t, http.StatusOK, out.Code, out.Body.String())
		var payload struct {
			Organization struct {
				ID   uuid.UUID
				Name string
			}
		}
		require.NoError(t, json.Unmarshal(out.Body.Bytes(), &payload))
		require.NotEqual(t, uuid.Nil, payload.Organization.ID)
		require.Equal(t, "My Org", payload.Organization.Name)
		out = request(http.MethodPost, prefix, `{}`)
		require.Equal(t, http.StatusUnprocessableEntity, out.Code, out.Body.String())
		out = request(http.MethodDelete, prefix+"/"+payload.Organization.ID.String(), "")
		require.Equal(t, http.StatusForbidden, out.Code, out.Body.String())
		require.Contains(t, out.Body.String(), "Test permission denial")
	}
	orgPath := "/api/v1/organization/" + actor.OrgID.String()
	out := request(http.MethodPatch, orgPath, `{"allowedMfaMethods":[]}`)
	require.Equal(t, http.StatusUnprocessableEntity, out.Code, out.Body.String())
	require.Contains(t, out.Body.String(), "Select at least one MFA method")
	out = request(http.MethodPatch, orgPath, `{"name":null}`)
	require.Equal(t, http.StatusUnprocessableEntity, out.Code, out.Body.String())
	require.Contains(t, out.Body.String(), "Expected string, received null")
	out = request(http.MethodPatch, orgPath, `{"name":"  After  ","maxSharedSecretViewLimit":null}`)
	require.Equal(t, http.StatusOK, out.Code, out.Body.String())
	require.Contains(t, out.Body.String(), `"message":"Successfully updated organization"`)
	require.Contains(t, out.Body.String(), `"name":"After"`)
	require.Contains(t, out.Body.String(), `"maxSharedSecretViewLimit":null`)
	require.Len(t, deps.auditEvents, 1)
	require.Equal(t, audit.EventTypeUpdateOrg, deps.auditEvents[0].Type)
	metadata, err := json.Marshal(deps.auditEvents[0].Metadata)
	require.NoError(t, err)
	require.JSONEq(t, `{"name":"After","maxSharedSecretViewLimit":null}`, string(metadata))
	out = request(http.MethodDelete, orgPath, "")
	require.Equal(t, http.StatusNotImplemented, out.Code, out.Body.String())
	require.Contains(t, out.Body.String(), "Organization deletion requires session issuance and deletion cleanup")
	unchanged, err := fake.FindView(context.Background(), actor.OrgID, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, "After", unchanged.Name)
	require.Equal(t, 2, deps.created)
}
