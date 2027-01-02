package route

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
)

type sharedPrefixRes struct {
	From string `json:"from"`
}

func TestRoute_TwoDomainsShareAPrefix(t *testing.T) {
	router := NewRouter(chi.NewRouter(), &Hooks{}, nil)
	register := func(path, from string) func(*Router) {
		return func(r *Router) {
			Register(r, Route[Empty, sharedPrefixRes]{
				Method: http.MethodGet, Path: path, OperationID: from, RateLimit: NoLimit,
				Handler: func(context.Context, *Empty) (*sharedPrefixRes, error) { return &sharedPrefixRes{From: from}, nil },
			})
		}
	}
	router.Route("/api/v1/organizations", register("/{organizationId}/plan", "billing"))
	router.Route("/api/v1/organizations", register("/product-stats", "stats"))
	router.Route("/api/v1", func(r *Router) { r.Route("/admin", register("/config", "admin")) })
	router.Route("/api/v1/admin", register("/usage-report", "usage"))

	for path, want := range map[string]string{
		"/api/v1/organizations/org-1/plan":    "billing",
		"/api/v1/organizations/product-stats": "stats",
		"/api/v1/admin/usage-report":          "usage",
	} {
		rec := httptest.NewRecorder()
		router.Mux().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, http.NoBody))
		if body := strings.TrimSpace(rec.Body.String()); rec.Code != http.StatusOK || body != `{"from":"`+want+`"}` {
			t.Errorf("GET %s = %d %s", path, rec.Code, rec.Body.String())
		}
	}
}
