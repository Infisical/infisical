package appconnections_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/vercel"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestVercelAppConnection_Create(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse the connection and name Vercel's reason when Vercel rejects the token", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		token := id.Nonce()
		fake := vercel.Open(t, fixture.FakenetAdmin(t, tn), token)
		fake.Fail(t, "GET", "/v2/user", http.StatusForbidden,
			fakenet.Body(`{"error":{"code":"forbidden","message":"Not authorized","invalidToken":true}}`))
		body, err := fixture.VercelAPITokenAppConnectionBody("refused-"+id.Short(), token)
		require.NoError(t, err)

		// Action
		res, err := tn.Admin.API.CreateVercelAppConnectionWithBodyWithResponse(t.Context(), "application/json", bytes.NewReader(body))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Contains(t, string(res.Body), "Failed to validate credentials")
		require.Contains(t, string(res.Body), "Not authorized")
		require.Equal(t, 1, fake.Received(t, "GET", "/v2/user"))
	})
}

// vercelProjects is what listVercelProjects answers: each team, then the personal
// account, with their projects.
type vercelProjects []struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
	Apps []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		Envs []struct {
			ID   string `json:"id"`
			Slug string `json:"slug"`
		} `json:"envs"`
		PreviewBranches []string `json:"previewBranches"`
	} `json:"apps"`
}

func listVercelProjects(t *testing.T, tn *harness.Tenant, connID uuid.UUID, search string) vercelProjects {
	t.Helper()
	params := &api.ListVercelProjectsParams{}
	if search != "" {
		params.ProjectSearch = &search
	}
	res, err := tn.Admin.API.ListVercelProjectsWithResponse(t.Context(), connID, params)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "listing Vercel projects: %s", apierr.Body(res.Body))
	var out vercelProjects
	require.NoError(t, json.Unmarshal(res.Body, &out))
	return out
}

func TestVercelAppConnection_ListProjects(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	setup := func(t *testing.T) (*harness.Tenant, *fixture.AppConnection, *vercel.ControlPlane) {
		t.Helper()
		tn := h.NewTenant(t)
		conn := fixture.NewAppConnection(t, tn, fixture.VercelAPITokenAppConnection)
		fake := vercel.Open(t, conn.FakenetAdmin(t), conn.Nonce())
		fake.Seed(t,
			vercel.SeedTeam(vercel.Team{ID: "team_acme", Name: "Acme", Slug: "acme"}),
			vercel.SeedProject("prj_web", vercel.Project{
				Name: "web", TeamID: "team_acme",
				CustomEnvironments: []vercel.CustomEnvironment{{ID: "env_staging", Slug: "staging"}},
				Branches:           []string{"main", "staging", "feature"},
			}),
			vercel.SeedProject("prj_api", vercel.Project{Name: "api", TeamID: "team_acme"}),
			vercel.SeedProject("prj_blog", vercel.Project{Name: "blog"}),
		)
		return tn, conn, fake
	}

	t.Run("should list each team and the personal account with their projects, custom environments and preview branches other than main", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, conn, _ := setup(t)

		// Action
		got := listVercelProjects(t, tn, conn.ID, "")

		// Assert
		require.Len(t, got, 2)
		require.Equal(t, []string{"team_acme", "user_harness"}, []string{got[0].ID, got[1].ID})
		require.Equal(t, "Personal Account", got[1].Name)
		require.Equal(t, []string{"blog"}, []string{got[1].Apps[0].Name})
		apps := map[string]int{}
		for i, a := range got[0].Apps {
			apps[a.Name] = i
		}
		require.Len(t, apps, 2)
		web := got[0].Apps[apps["web"]]
		require.Equal(t, "prj_web", web.ID)
		require.Len(t, web.Envs, 1)
		require.Equal(t, "env_staging", web.Envs[0].ID)
		require.Equal(t, []string{"staging", "feature"}, web.PreviewBranches)
	})

	t.Run("should list only the projects whose name matches the search", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, conn, _ := setup(t)

		// Action
		got := listVercelProjects(t, tn, conn.ID, "we")

		// Assert
		require.Len(t, got, 2)
		require.Len(t, got[0].Apps, 1)
		require.Equal(t, "web", got[0].Apps[0].Name)
		require.Empty(t, got[1].Apps)
	})

	t.Run("should still list a project when Vercel refuses to list its custom environments", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, conn, fake := setup(t)
		fake.Fail(t, "GET", "/v10/projects/web/custom-environments", http.StatusForbidden)

		// Action
		got := listVercelProjects(t, tn, conn.ID, "web")

		// Assert
		require.Len(t, got[0].Apps, 1)
		require.Empty(t, got[0].Apps[0].Envs)
		require.Equal(t, []string{"staging", "feature"}, got[0].Apps[0].PreviewBranches)
	})
}
