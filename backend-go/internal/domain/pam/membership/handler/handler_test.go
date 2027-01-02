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
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/pam/membership/handler"
	"github.com/infisical/api/internal/domain/pam/membership/models"
	"github.com/infisical/api/internal/domain/pam/membership/service"
	pammembershiptest "github.com/infisical/api/internal/domain/pam/membership/testing"
	permmodels "github.com/infisical/api/internal/domain/pam/permission/models"
	permservice "github.com/infisical/api/internal/domain/pam/permission/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type project string

func (p project) Resolve(context.Context, uuid.UUID) (string, error) { return string(p), nil }

type products struct{ admins map[uuid.UUID]bool }

func (p products) IsAdmin(_ context.Context, actor *auth.Identity, _ string) (bool, error) {
	return p.admins[actor.ActorID], nil
}
func (products) AssertRead(context.Context, *auth.Identity, string, string) error { return nil }

type noPermissions struct{}

func (noPermissions) GetPermission(context.Context, permservice.Caller, string, string, string) (*permmodels.Permission, error) {
	return permmodels.NoPermission(), nil
}

func (noPermissions) ResourceIDsWithActions(context.Context, permservice.Caller, string, permmodels.ActionFilter) (permservice.ResourceIDs, error) {
	return permservice.ResourceIDs{}, nil
}

type directory struct {
	users     map[uuid.UUID]bool
	usernames map[string]uuid.UUID
	ambiguous []string
	accounts  map[uuid.UUID]models.Account
}

func (d *directory) User(_ context.Context, id uuid.UUID) (*models.UserRecord, error) {
	if !d.users[id] {
		return nil, nil
	}
	return &models.UserRecord{ID: id}, nil
}
func (*directory) GroupExists(context.Context, uuid.UUID) (bool, error) { return false, nil }
func (*directory) Identity(context.Context, uuid.UUID) (*models.IdentityRecord, error) {
	return nil, nil
}

func (*directory) Identities(context.Context, []uuid.UUID) (map[uuid.UUID]models.IdentityRecord, error) {
	return map[uuid.UUID]models.IdentityRecord{}, nil
}
func (*directory) FolderExists(context.Context, string, uuid.UUID) (bool, error) { return false, nil }
func (d *directory) Account(_ context.Context, id uuid.UUID) (*models.Account, error) {
	a, ok := d.accounts[id]
	if !ok {
		return nil, nil
	}
	return &a, nil
}

func (d *directory) UsersByIdentifier(_ context.Context, _ uuid.UUID, identifiers []string) (map[string]uuid.UUID, []string, error) {
	found := map[string]uuid.UUID{}
	for _, i := range identifiers {
		if id, ok := d.usernames[i]; ok {
			found[i] = id
		}
	}
	return found, d.ambiguous, nil
}

type noSessions struct{}

func (noSessions) CloseLosingAccess(context.Context, *pgtx.Tx, string, uuid.UUID, []uuid.UUID, []uuid.UUID) error {
	return nil
}

type noApprovals struct{}

func (noApprovals) RemoveFromFolderPolicies(context.Context, *pgtx.Tx, string, *uuid.UUID, models.Subject) error {
	return nil
}

type noLimits struct{}

func (noLimits) ResourceLimits(context.Context, uuid.UUID) licensemodels.ResourceLimits {
	return licensemodels.NoResourceLimits()
}

type noMeter struct{}

func (noMeter) PamIdentitiesChanged(context.Context, uuid.UUID) {}

type noEvents struct{}

func (noEvents) Record(context.Context, *auth.Identity, string, service.Event) {}

type noLocks struct{}

func (noLocks) OrgAccess(context.Context, uuid.UUID, []uuid.UUID) error { return nil }
func (noLocks) ProjectAdmins(context.Context, string) error             { return nil }

type server struct {
	t         *testing.T
	mux       *chi.Mux
	store     *pammembershiptest.FakeStore
	dir       *directory
	orgID     uuid.UUID
	projectID string
}

func newServer(t *testing.T) *server {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	fake := pammembershiptest.NewFakeStore()
	s := &server{t: t, store: fake, orgID: fake.NewOrg(t),
		dir: &directory{users: map[uuid.UUID]bool{}, usernames: map[string]uuid.UUID{}, accounts: map[uuid.UUID]models.Account{}}}
	s.projectID = fake.NewPamProject(t, s.orgID)
	adminID := s.user()
	svc := service.New(&service.Deps{
		Tx:      pgtx.NewInMemoryRunner(service.Stores{Members: fake, Locks: noLocks{}}, fake.Snapshot),
		Members: fake, Products: products{admins: map[uuid.UUID]bool{adminID: true}}, Permissions: noPermissions{},
		Directory: s.dir, Sessions: noSessions{}, Approvals: noApprovals{}, Limits: noLimits{}, Meter: noMeter{},
		Events: noEvents{}, Now: time.Now, Logger: logger,
	})
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: adminID, OrgID: s.orgID, RootOrgID: s.orgID}
	ew := httpx.NewErrorWriter(logger)
	s.mux = chi.NewRouter()
	r := route.NewRouter(s.mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					if req.Header.Get("Authorization") == "" {
						ew.Write(w, req, errutil.Unauthorized("Token missing"))
						return
					}
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), actor)))
				})
			}
		},
	}, nil)
	h := handler.New(svc, project(s.projectID))
	r.Route("/api/v1/pam/memberships", h.RegisterProduct)
	r.Route("/api/v1/pam/folders", h.RegisterFolderMembers)
	r.Route("/api/v1/pam/accounts", h.RegisterAccountMembers)
	return s
}

func (s *server) user() uuid.UUID {
	id := s.store.NewUser(s.t, s.orgID, true)
	s.dir.users[id] = true
	return id
}

func (s *server) do(method, path, body string) (int, map[string]any) {
	s.t.Helper()
	var reader io.Reader = http.NoBody
	if body != "" {
		reader = strings.NewReader(body)
	}
	req := httptest.NewRequestWithContext(s.t.Context(), method, path, reader)
	req.Header.Set("Authorization", "Bearer token")
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	var out map[string]any
	require.NoError(s.t, json.Unmarshal(rec.Body.Bytes(), &out), rec.Body.String())
	return rec.Code, out
}

func TestAddProductUsers_ByEmailAndSkipsExistingMembers(t *testing.T) {
	s := newServer(t)
	userID := s.user()
	s.dir.usernames["jane@example.com"] = userID

	code, body := s.do(http.MethodPost, "/api/v1/pam/memberships/users", `{"emails":["jane@example.com"],"role":"member"}`)
	require.Equal(t, http.StatusOK, code, body)
	memberships := body["memberships"].([]any)
	require.Len(t, memberships, 1)
	m := memberships[0].(map[string]any)
	assert.Equal(t, userID.String(), m["userId"])
	assert.Equal(t, "member", m["role"])
	assert.NotContains(t, m, "groupId")
	assert.Equal(t, []any{}, body["skipped"])

	code, body = s.do(http.MethodGet, "/api/v1/pam/memberships/users", "")
	require.Equal(t, http.StatusOK, code, body)
	assert.Len(t, body["members"], 1)

	code, body = s.do(http.MethodPost, "/api/v1/pam/memberships/users", `{"userIds":["`+userID.String()+`"],"role":"admin"}`)
	require.Equal(t, http.StatusOK, code, body)
	assert.Equal(t, []any{}, body["memberships"])
	assert.Len(t, body["skipped"], 1)
}

func TestAddProductUsers_RejectsInvalidBodiesWithoutChanges(t *testing.T) {
	s := newServer(t)
	for _, tc := range []struct{ body, message string }{
		{`{"role":"member"}`, "Provide at least one userId or email."},
		{`{"emails":["Jane@example.com"],"role":"member"}`, "Email must be lowercase"},
	} {
		code, body := s.do(http.MethodPost, "/api/v1/pam/memberships/users", tc.body)
		require.Equal(t, http.StatusUnprocessableEntity, code, body)
		assert.Equal(t, "ValidationFailure", body["error"])
		assert.Contains(t, mustJSON(t, body["message"]), tc.message)
	}
	// The "at least one" refine is object-level, so Zod skips it while a field is invalid.
	code, body := s.do(http.MethodPost, "/api/v1/pam/memberships/users", `{"userIds":[],"role":"owner"}`)
	require.Equal(t, http.StatusUnprocessableEntity, code, body)
	assert.Len(t, body["message"], 1)
	assert.Contains(t, mustJSON(t, body["message"]), "Invalid enum value. Expected 'admin' | 'member', received 'owner'")

	_, body = s.do(http.MethodGet, "/api/v1/pam/memberships/users", "")
	assert.Equal(t, []any{}, body["members"])
}

func TestAddProductUsers_AmbiguousSSOIdentifier(t *testing.T) {
	s := newServer(t)
	s.dir.ambiguous = []string{"dup@example.com"}

	code, body := s.do(http.MethodPost, "/api/v1/pam/memberships/users", `{"emails":["dup@example.com"],"role":"member"}`)
	require.Equal(t, http.StatusBadRequest, code, body)
	assert.Equal(t, "BadRequest", body["error"])
	assert.Equal(t, "Identifier(s) 'dup@example.com' match more than one SSO account in this organization. Use the user's email address instead, or contact support to resolve the duplicate.", body["message"])
}

func TestAccountMembers_NotFoundBeforeForbidden(t *testing.T) {
	s := newServer(t)
	code, body := s.do(http.MethodGet, "/api/v1/pam/accounts/"+uuid.NewString()+"/users", "")
	require.Equal(t, http.StatusNotFound, code, body)
	assert.Contains(t, body["message"], "Account with ID")

	accountID := uuid.New()
	s.dir.accounts[accountID] = models.Account{ID: accountID, ProjectID: s.projectID}
	code, body = s.do(http.MethodGet, "/api/v1/pam/accounts/"+accountID.String()+"/users", "")
	require.Equal(t, http.StatusForbidden, code, body)
	assert.Equal(t, "PermissionDenied", body["error"])
	assert.Equal(t, "You are not allowed to manage-members on pam-resource", body["message"])
}

func TestMembershipRoutes_RequireAuth(t *testing.T) {
	s := newServer(t)
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/pam/memberships/users", http.NoBody))
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	return string(b)
}
