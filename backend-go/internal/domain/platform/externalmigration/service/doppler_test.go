package service_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/externalmigration/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type tokenConnections struct{ err error }

func (c tokenConnections) DopplerToken(context.Context, *auth.Identity, uuid.UUID) (string, error) {
	return "dp.token", c.err
}

// fakeDoppler serves total projects, environments and configs, paged like Doppler's API.
func fakeDoppler(t *testing.T, total int, calls *int) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		*calls++
		if r.Header.Get("Authorization") != "Bearer dp.token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		page, _ := strconv.Atoi(r.URL.Query().Get("page"))
		perPage, _ := strconv.Atoi(r.URL.Query().Get("per_page"))
		items := []map[string]any{}
		for i := (page - 1) * perPage; i < total && i < page*perPage; i++ {
			items = append(items, map[string]any{"id": fmt.Sprint(i), "slug": fmt.Sprint("s", i), "name": "n",
				"project": r.URL.Query().Get("project"), "root": true, "environment": "dev", "description": nil})
		}
		key := map[string]string{"/v3/projects": "projects", "/v3/environments": "environments", "/v3/configs": "configs"}[r.URL.Path]
		_ = json.NewEncoder(w).Encode(map[string]any{key: items})
	}))
}

func newDopplerService(srv *httptest.Server, conns service.DopplerConnections) *service.Service {
	return service.New(&service.Deps{Doppler: conns, HTTP: srv.Client(), DopplerURL: srv.URL})
}

func TestDopplerListsReadEveryPage(t *testing.T) {
	calls := 0
	srv := fakeDoppler(t, 73, &calls)
	defer srv.Close()
	svc := newDopplerService(srv, tokenConnections{})

	projects, err := svc.DopplerProjects(t.Context(), &auth.Identity{}, uuid.New())
	if err != nil || len(projects) != 73 || calls != 2 || projects[72].Slug != "s72" {
		t.Fatalf("projects = %d (%v), calls %d", len(projects), err, calls)
	}
	environments, err := svc.DopplerEnvironments(t.Context(), &auth.Identity{}, uuid.New(), "backend")
	if err != nil || len(environments) != 73 || environments[0].Project != "backend" {
		t.Fatalf("environments = %+v (%v)", environments, err)
	}
	configs, err := svc.DopplerConfigs(t.Context(), &auth.Identity{}, uuid.New(), "backend")
	if err != nil || len(configs) != 73 || !configs[0].Root || configs[0].Environment != "dev" {
		t.Fatalf("configs = %+v (%v)", configs, err)
	}
}

func TestDopplerListStopsAtThePageCap(t *testing.T) {
	calls := 0
	srv := fakeDoppler(t, 5000, &calls)
	defer srv.Close()
	projects, err := newDopplerService(srv, tokenConnections{}).DopplerProjects(t.Context(), &auth.Identity{}, uuid.New())
	if err != nil || len(projects) != 1000 || calls != 20 {
		t.Fatalf("projects = %d (%v), calls %d", len(projects), err, calls)
	}
}

func TestDopplerRefusedConnectionCallsNothing(t *testing.T) {
	calls := 0
	srv := fakeDoppler(t, 1, &calls)
	defer srv.Close()
	refusal := errutil.Forbidden("You are not allowed to connect")
	_, err := newDopplerService(srv, tokenConnections{err: refusal}).DopplerProjects(t.Context(), &auth.Identity{}, uuid.New())
	if err != refusal || calls != 0 {
		t.Fatalf("err = %v, calls %d", err, calls)
	}
}
