package route_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type createTagReq struct {
	ProjectID string   `path:"projectId"`
	Limit     int      `query:"limit" default:"20" validate:"max=100"`
	Include   []string `query:"include"`
	DryRun    *bool    `query:"dryRun"`
	IfMatch   string   `header:"If-Match"`
	Body      struct {
		Slug  string `json:"slug" validate:"required,max=8"`
		Color string `json:"color,omitempty" doc:"Hex color" enum:"red,blue"`
	}
}

type createTagRes struct {
	Tag tag `json:"tag"`
}

type tag struct {
	ID    string   `json:"id"`
	Slug  string   `json:"slug"`
	Limit int      `json:"limit"`
	Incl  []string `json:"include"`
	Dry   *bool    `json:"dryRun"`
}

func newRouter(t *testing.T) (*route.Router, http.Handler) {
	t.Helper()
	mux := chi.NewRouter()
	ew := httpx.NewErrorWriter(slog.New(slog.NewTextHandler(io.Discard, nil)))
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					if req.Header.Get("Authorization") == "" {
						ew.Write(w, req, errutil.Unauthorized("Token missing"))
						return
					}
					next.ServeHTTP(w, req)
				})
			}
		},
	}, nil)
	r.Route("/api/v1/projects", func(r *route.Router) {
		route.Register(r, route.Route[createTagReq, createTagRes]{
			Method:      http.MethodPost,
			Path:        "/{projectId}/tags",
			OperationID: "createSecretTag",
			Tags:        []string{"Folders"},
			Auth:        route.Auth(auth.AuthModeJWT),
			Validate: func(_ context.Context, req *createTagReq) error {
				if req.Body.Slug == "bad" {
					return errutil.Invalid("Slug is reserved", "slug")
				}
				return nil
			},
			Handler: func(_ context.Context, req *createTagReq) (*createTagRes, error) {
				if req.Body.Slug == "dup" {
					return nil, errutil.Conflict("Tag already exists")
				}
				if req.Body.Slug == "boom" {
					return nil, io.ErrUnexpectedEOF
				}
				return &createTagRes{Tag: tag{ID: req.ProjectID, Slug: req.Body.Slug, Limit: req.Limit, Incl: req.Include, Dry: req.DryRun}}, nil
			},
		})
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: http.MethodDelete, Path: "/noop", Status: http.StatusNoContent, Hidden: true,
			Handler: func(context.Context, *route.Empty) (*route.Empty, error) { return &route.Empty{}, nil },
		})
	})
	return r, mux
}

func do(h http.Handler, method, url, body string, hdr map[string]string) (status int, out map[string]any) {
	req := httptest.NewRequestWithContext(context.Background(), method, url, strings.NewReader(body))
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

var authed = map[string]string{"Authorization": "Bearer x", "Content-Type": "application/json"}

func TestRegister_BindsEveryInputSource(t *testing.T) {
	_, h := newRouter(t)
	code, out := do(h, "POST", "/api/v1/projects/p1/tags?include=a,b&include=c&dryRun=true", `{"slug":"ok"}`, authed)
	if code != 200 {
		t.Fatalf("status %d: %v", code, out)
	}
	got := out["tag"].(map[string]any)
	if got["id"] != "p1" || got["slug"] != "ok" || got["limit"] != float64(20) || got["dryRun"] != true || len(got["include"].([]any)) != 3 {
		t.Fatalf("unexpected binding: %v", got)
	}
}

func TestRegister_Errors(t *testing.T) {
	_, h := newRouter(t)
	cases := []struct {
		name, url, body string
		hdr             map[string]string
		status          int
		errName         string
	}{
		{"unauthenticated", "/api/v1/projects/p1/tags", `{"slug":"ok"}`, nil, 401, "UnauthorizedError"},
		{"missing required", "/api/v1/projects/p1/tags", `{}`, authed, 422, "ValidationFailure"},
		{"empty body is {}", "/api/v1/projects/p1/tags", ``, authed, 422, "ValidationFailure"},
		{"too long", "/api/v1/projects/p1/tags", `{"slug":"123456789"}`, authed, 422, "ValidationFailure"},
		{"wrong json type", "/api/v1/projects/p1/tags", `{"slug":1}`, authed, 422, "ValidationFailure"},
		{"bad query type", "/api/v1/projects/p1/tags?limit=abc", `{"slug":"ok"}`, authed, 422, "ValidationFailure"},
		{"query over max", "/api/v1/projects/p1/tags?limit=500", `{"slug":"ok"}`, authed, 422, "ValidationFailure"},
		{"custom validate", "/api/v1/projects/p1/tags", `{"slug":"bad"}`, authed, 422, "ValidationFailure"},
		{"malformed json", "/api/v1/projects/p1/tags", `{`, authed, 400, "BadRequest"},
		{"domain error", "/api/v1/projects/p1/tags", `{"slug":"dup"}`, authed, 409, "Conflict"},
		{"unknown error is masked", "/api/v1/projects/p1/tags", `{"slug":"boom"}`, authed, 500, "InternalServerError"},
		{"wrong content type", "/api/v1/projects/p1/tags", `slug=ok`, map[string]string{"Authorization": "x", "Content-Type": "text/plain"}, 415, "UnsupportedMediaType"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, out := do(h, "POST", tc.url, tc.body, tc.hdr)
			if code != tc.status || out["error"] != tc.errName || out["statusCode"] != float64(tc.status) {
				t.Fatalf("got %d %v", code, out)
			}
			if tc.status == 422 {
				issues, ok := out["message"].([]any)
				if !ok || len(issues) == 0 || issues[0].(map[string]any)["path"] == nil {
					t.Fatalf("message must be a list of issues: %v", out["message"])
				}
			}
			if tc.status == 500 && out["message"] != "Something went wrong" {
				t.Fatalf("5xx message must be masked: %v", out["message"])
			}
		})
	}
}

func TestRegister_ScimBodyAndNoContent(t *testing.T) {
	_, h := newRouter(t)
	code, _ := do(h, "POST", "/api/v1/projects/p1/tags", `{"slug":"ok"}`, map[string]string{"Authorization": "x", "Content-Type": "application/scim+json"})
	if code != 200 {
		t.Fatalf("scim+json body rejected: %d", code)
	}
	code, out := do(h, "DELETE", "/api/v1/projects/noop", "", nil)
	if code != 204 || out != nil {
		t.Fatalf("got %d %v", code, out)
	}
}

func TestRegister_FormBody(t *testing.T) {
	_, h := newRouter(t)
	form := map[string]string{"Authorization": "x", "Content-Type": "application/x-www-form-urlencoded"}
	code, out := do(h, "POST", "/api/v1/projects/p1/tags", `slug=ok&color=%23fff`, form)
	if code != 200 {
		t.Fatalf("urlencoded body rejected: %d %v", code, out)
	}
	code, out = do(h, "POST", "/api/v1/projects/p1/tags", `color=red`, form)
	if code != 422 || out["error"] != "ValidationFailure" {
		t.Fatalf("form without the required field: got %d %v", code, out)
	}
}

func TestSpec_DocumentsDefaultErrorResponses(t *testing.T) {
	r, _ := newRouter(t)
	raw, _ := json.Marshal(r.Spec().Document())
	var doc struct {
		Paths map[string]map[string]struct {
			Responses map[string]json.RawMessage `json:"responses"`
		} `json:"paths"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Paths) == 0 {
		t.Fatal("no paths documented")
	}
	for path, item := range doc.Paths {
		for method, op := range item {
			for _, status := range []string{"400", "401", "403", "404", "422", "500"} {
				if _, ok := op.Responses[status]; !ok {
					t.Errorf("%s %s does not document %s", method, path, status)
				}
			}
		}
	}
}

func TestSpec_Document(t *testing.T) {
	r, _ := newRouter(t)
	doc, _ := json.Marshal(r.Spec().Document())
	var parsed struct {
		Paths map[string]map[string]struct {
			OperationID string `json:"operationId"`
			Parameters  []struct{ Name, In string }
			RequestBody struct {
				Content map[string]struct {
					Schema struct {
						Required   []string
						Properties map[string]map[string]any
					}
				}
			}
		}
	}
	if err := json.Unmarshal(doc, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Paths) != 1 {
		t.Fatalf("hidden route must be excluded: %s", doc)
	}
	op := parsed.Paths["/api/v1/projects/{projectId}/tags"]["post"]
	body := op.RequestBody.Content["application/json"].Schema
	if op.OperationID != "createSecretTag" || len(op.Parameters) != 5 || len(body.Required) != 1 || body.Required[0] != "slug" {
		t.Fatalf("unexpected operation: %s", doc)
	}
	if body.Properties["color"]["description"] != "Hex color" || len(body.Properties["color"]["enum"].([]any)) != 2 {
		t.Fatalf("doc/enum tags not applied: %v", body.Properties["color"])
	}
}
