package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	grouphandler "github.com/infisical/api/internal/domain/platform/group/handler"
	groupservice "github.com/infisical/api/internal/domain/platform/group/service"
	grouptest "github.com/infisical/api/internal/domain/platform/group/testing"
	projectmemberhandler "github.com/infisical/api/internal/domain/platform/projectmember/handler"
	projectmembermodels "github.com/infisical/api/internal/domain/platform/projectmember/models"
	projectmemberservice "github.com/infisical/api/internal/domain/platform/projectmember/service"
	projectmembertest "github.com/infisical/api/internal/domain/platform/projectmember/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type allowAll struct{}

func (allowAll) GetProjectRules(context.Context, *auth.Identity, string) (*casl.Ability, error) {
	return casl.NewAbility([]casl.Rule{{Action: casl.StringList{"manage"}, Subject: casl.StringList{"all"}}})
}

func (allowAll) ResolveMemberRoles(context.Context, *projectmembermodels.Project, []string, bool) ([]casl.RolePermission, access.CustomRoleIDs, error) {
	return nil, nil, nil
}

func (allowAll) AssertReadMembers(context.Context, *auth.Identity, string) error { return nil }
func (allowAll) AssertGroups(context.Context, *auth.Identity, string, groupservice.Action) error {
	return nil
}

type allowOrg struct{}

func (allowOrg) AssertReadMembers(context.Context, *auth.Identity) error                 { return nil }
func (allowOrg) AssertGroups(context.Context, *auth.Identity, groupservice.Action) error { return nil }

// The group and project member capabilities share the /api/v1/projects and /api/v2/workspace
// prefixes; this mounts them the way their wire files do and reads through HTTP.
func TestProjectMembershipRoutes(t *testing.T) {
	logger := slog.New(slog.DiscardHandler)
	members, groups := projectmembertest.NewFakeStore(), grouptest.NewFakeStore()
	org := members.NewOrg()
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: org, RootOrgID: org}

	memberHandler := projectmemberhandler.New(projectmemberservice.New(t.Context(), logger,
		&projectmemberservice.Deps{Store: members, OrgPermission: allowOrg{}, ProjectPermission: allowAll{}, Usernames: federatedUsernames{members},
			Update: projectmemberservice.UpdateDeps{Permission: allowAll{}}}))
	groupHandler := grouphandler.New(groupservice.New(t.Context(), logger,
		&groupservice.Deps{Store: groups, OrgPermission: allowOrg{}, ProjectPermission: allowAll{}}))

	router := route.NewRouter(chi.NewRouter(), &route.Hooks{
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), actor)))
				})
			}
		},
		WriteError: func(w http.ResponseWriter, _ *http.Request, err error) {
			status := http.StatusInternalServerError
			var apiErr *errutil.Error
			if errors.As(err, &apiErr) {
				status = apiErr.Status
			}
			http.Error(w, err.Error(), status)
		},
	}, nil)
	router.Route("/api/v1/projects", groupHandler.RegisterProjects)
	router.Route("/api/v2/workspace", groupHandler.RegisterDeprecatedProjects)
	router.Route("/api/v1/projects", memberHandler.Register)
	router.Route("/api/v1/workspace", memberHandler.RegisterWorkspaceV1)
	router.Route("/api/v2/workspace", memberHandler.RegisterWorkspaceV2)
	router.Route("/api/v1/projects", memberHandler.RegisterIdentityMemberships)
	router.Route("/api/v2/workspace", memberHandler.RegisterDeprecatedIdentityMemberships)
	router.Route("/api/v1/organization", groupHandler.RegisterOrganization)
	router.Route("/api/v1/organization", memberHandler.RegisterOrganizationIdentityMemberships)
	router.Route("/api/v1/additional-privilege/identity", memberHandler.RegisterIdentityPrivileges)

	projectID := members.NewProject(org)
	alice := members.NewUser("alice@example.com")
	membershipID := members.AddMember(projectID, alice, "admin")

	get := func(t *testing.T, path string) (int, string) {
		t.Helper()
		rec := httptest.NewRecorder()
		router.Mux().ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, path, http.NoBody))
		body, _ := io.ReadAll(rec.Body)
		return rec.Code, string(body)
	}

	t.Run("membership shape", func(t *testing.T) {
		code, body := get(t, "/api/v1/projects/"+projectID+"/memberships/"+membershipID.String())
		if code != http.StatusOK {
			t.Fatalf("status %d: %s", code, body)
		}
		var res struct {
			Membership map[string]json.RawMessage `json:"membership"`
		}
		if err := json.Unmarshal([]byte(body), &res); err != nil {
			t.Fatal(err)
		}
		for _, key := range []string{"id", "createdAt", "userId", "projectId", "user", "roles"} {
			if _, ok := res.Membership[key]; !ok {
				t.Errorf("membership lacks %q: %s", key, body)
			}
		}
		if _, ok := res.Membership["updatedAt"]; ok {
			t.Errorf("membership has updatedAt, which the TS schema omits: %s", body)
		}
		var roles []map[string]any
		if err := json.Unmarshal(res.Membership["roles"], &roles); err != nil || len(roles) != 1 {
			t.Fatalf("roles = %s", res.Membership["roles"])
		}
		if value, present := roles[0]["customRoleId"]; !present || value != nil || roles[0]["role"] != "admin" {
			t.Errorf("role = %v", roles[0])
		}
	})

	t.Run("every alias lists the member", func(t *testing.T) {
		for _, path := range []string{
			"/api/v1/projects/" + projectID + "/memberships",
			"/api/v1/workspace/" + projectID + "/memberships",
		} {
			code, body := get(t, path)
			var res struct {
				Memberships []struct {
					ID     uuid.UUID `json:"id"`
					UserID uuid.UUID `json:"userId"`
				} `json:"memberships"`
			}
			if err := json.Unmarshal([]byte(body), &res); err != nil || code != http.StatusOK {
				t.Fatalf("%s: %d %s", path, code, body)
			}
			if len(res.Memberships) != 1 || res.Memberships[0].ID != membershipID || res.Memberships[0].UserID != alice {
				t.Errorf("%s: %s", path, body)
			}
		}
	})

	t.Run("group routes are not shadowed by the membership ID route", func(t *testing.T) {
		code, body := get(t, "/api/v1/projects/"+projectID+"/memberships/groups")
		if code != http.StatusOK || body != `{"groupMemberships":[]}` {
			t.Fatalf("%d %q", code, body)
		}
	})

	t.Run("unknown membership and user are 404", func(t *testing.T) {
		for _, path := range []string{
			"/api/v1/projects/" + projectID + "/memberships/" + uuid.NewString(),
			"/api/v1/projects/" + uuid.NewString() + "/user/" + alice.String() + "/membership",
		} {
			if code, body := get(t, path); code != http.StatusNotFound {
				t.Errorf("%s: %d %s", path, code, body)
			}
		}
	})

	t.Run("available users is not read as a membership ID", func(t *testing.T) {
		candidate := members.NewUser("bob@example.com")
		members.AddOrgMember(org, candidate, true)
		members.AddOrgMember(org, alice, true)
		code, body := get(t, "/api/v1/projects/"+projectID+"/memberships/available-users")
		want := `{"users":[{"id":"` + candidate.String() + `","username":"bob@example.com","email":"bob@example.com","firstName":null,"lastName":null}]}`
		if code != http.StatusOK || strings.TrimSpace(body) != want {
			t.Fatalf("%d %s", code, body)
		}
	})

	t.Run("membership details by username", func(t *testing.T) {
		for _, path := range []string{"/api/v1/projects/", "/api/v1/workspace/"} {
			req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, path+projectID+"/memberships/details",
				strings.NewReader(`{"username":" alice@example.com "}`))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			router.Mux().ServeHTTP(rec, req)
			var res struct {
				Membership map[string]json.RawMessage `json:"membership"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil || rec.Code != http.StatusOK {
				t.Fatalf("%s: %d %s", path, rec.Code, rec.Body)
			}
			if _, ok := res.Membership["createdAt"]; ok {
				t.Errorf("%s: details carry createdAt, which the TS schema omits", path)
			}
			want := `{"id":"` + alice.String() + `","username":"alice@example.com","email":"alice@example.com","firstName":null,"lastName":null,"publicKey":""}`
			if string(res.Membership["user"]) != want {
				t.Errorf("%s: user = %s", path, res.Membership["user"])
			}
		}
	})

	t.Run("membership details resolve SSO aliases and refuse ambiguity", func(t *testing.T) {
		const identifier = "IdP-subject"
		members.AddAlias(org, alice, "oidc", identifier)
		details := func(prefix string) *httptest.ResponseRecorder {
			req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, prefix+projectID+"/memberships/details", strings.NewReader(`{"username":"IdP-subject"}`))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			router.Mux().ServeHTTP(rec, req)
			return rec
		}
		for _, prefix := range []string{"/api/v1/projects/", "/api/v1/workspace/"} {
			rec := details(prefix)
			if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), membershipID.String()) {
				t.Fatalf("%s: %d %s", prefix, rec.Code, rec.Body)
			}
		}
		members.AddAlias(org, members.NewUser("another@example.com"), "saml", identifier)
		for _, prefix := range []string{"/api/v1/projects/", "/api/v1/workspace/"} {
			rec := details(prefix)
			const message = "Identifier(s) 'IdP-subject' match more than one SSO account in this organization. Use the user's email address instead, or contact support to resolve the duplicate."
			if rec.Code != http.StatusBadRequest || strings.TrimSpace(rec.Body.String()) != message {
				t.Fatalf("%s: %d %s", prefix, rec.Code, rec.Body)
			}
		}
	})

	t.Run("unported routes answer 501", func(t *testing.T) {
		for _, path := range []string{
			"/api/v1/projects/" + projectID + "/memberships/" + membershipID.String() + "/permissions/audit",
			"/api/v1/projects/" + projectID + "/memberships/identities/" + uuid.NewString() + "/permissions/audit",
			"/api/v1/additional-privilege/identity/",
			"/api/v1/additional-privilege/identity",
			"/api/v1/additional-privilege/identity/some-slug",
		} {
			if code, body := get(t, path); code != http.StatusNotImplemented {
				t.Errorf("%s: %d %s", path, code, body)
			}
		}
	})
	t.Run("deprecated identity reads are wired on both mounts", func(t *testing.T) {
		for _, prefix := range []string{"/api/v1/projects/", "/api/v2/workspace/"} {
			list := prefix + projectID + "/identity-memberships"
			if code, body := get(t, list); code != http.StatusOK || strings.TrimSpace(body) != `{"identityMemberships":[],"totalCount":0}` {
				t.Errorf("%s: %d %s", list, code, body)
			}
			if code, body := get(t, list+"/"+uuid.NewString()); code != http.StatusNotFound {
				t.Errorf("%s: %d %s", list, code, body)
			}
		}
	})
}
