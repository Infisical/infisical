package permission

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
)

func TestMemoize_ResolvesOncePerRequestAndKey(t *testing.T) {
	calls := 0
	resolve := func() (int, error) { calls++; return calls, nil }

	ctx := reqctx.WithMemoizer(context.Background())
	first, _ := memoize(ctx, "a", resolve)
	again, _ := memoize(ctx, "a", resolve)
	other, _ := memoize(ctx, "b", resolve)
	if first != 1 || again != 1 || other != 2 {
		t.Fatalf("got %d, %d, %d", first, again, other)
	}

	if next, _ := memoize(reqctx.WithMemoizer(context.Background()), "a", resolve); next != 3 {
		t.Errorf("expected a new request to resolve again, got %d", next)
	}
	if unmemoized, _ := memoize(context.Background(), "a", resolve); unmemoized != 4 {
		t.Errorf("expected no memo to resolve every time, got %d", unmemoized)
	}
}

func TestMemoize_RemembersARefusal(t *testing.T) {
	calls := 0
	refused := errors.New("refused")
	ctx := reqctx.WithMemoizer(context.Background())
	for range 2 {
		if _, err := memoize(ctx, "a", func() (int, error) { calls++; return 0, refused }); !errors.Is(err, refused) {
			t.Fatalf("got %v", err)
		}
	}
	if calls != 1 {
		t.Errorf("expected one resolution, got %d", calls)
	}
}

func TestFaithfulAbility_BuiltInRolesAndTemplates(t *testing.T) {
	rules, parseErrors := buildProjectPermissionRules([]roleWithPermissions{{Role: project.RoleViewer}})
	if len(parseErrors) != 0 {
		t.Fatal(parseErrors)
	}
	builtIn, err := json.Marshal(rules)
	if err != nil {
		t.Fatal(err)
	}
	custom := `[{"action":"read","subject":"secrets","conditions":{"environment":"{{identity.metadata.env}}"}},
		{"action":"read","subject":"secrets","inverted":true,"conditions":{"secretPath":{"$glob":"/private/**"}}},
		{"action":"edit","subject":"secrets","conditions":{"secretPath":{"$glob":"/{{identity.username}}/*"}}}]`

	viewer, err := faithfulAbility(builtIn, casl.TemplateIdentity{ID: "1"})
	if err != nil {
		t.Fatal(err)
	}
	if !viewer.Can("read", "secret-folders", nil) || viewer.Can("create", "secret-folders", nil) {
		t.Error("expected the viewer role to read but not create folders")
	}

	ability, err := faithfulAbility([]byte(custom), casl.TemplateIdentity{ID: "1", Username: "ci", Metadata: map[string]string{"env": "prod"}})
	if err != nil {
		t.Fatal(err)
	}
	checks := []struct {
		action string
		fields map[string]any
		want   bool
	}{
		{"read", map[string]any{"environment": "prod", "secretPath": "/app"}, true},
		{"read", map[string]any{"environment": "dev", "secretPath": "/app"}, false},
		{"read", map[string]any{"environment": "prod", "secretPath": "/private/keys"}, false},
		{"edit", map[string]any{"secretPath": "/ci/token"}, true},
		{"edit", map[string]any{"secretPath": "/other/token"}, false},
		{"read", nil, true},
	}
	for _, check := range checks {
		if got := ability.Can(check.action, "secrets", check.fields); got != check.want {
			t.Errorf("Can(%s, %v) = %v", check.action, check.fields, got)
		}
	}
}
