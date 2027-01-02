package allowedappstest

import (
	"context"
	"reflect"
	"sort"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/agentvault/allowedapps/models"
	"github.com/infisical/api/internal/domain/agentvault/allowedapps/store"
)

// TB is the part of testing.TB fixtures use.
type TB interface {
	Helper()
	Fatalf(format string, args ...any)
}

// Fixtures seed the rows an allowed-apps store reads but does not own.
type Fixtures interface {
	Project(t TB) string
	// AppSession adds a live app session of a client.
	AppSession(t TB, projectID, clientID string) string
}

// RunStoreContract checks behavior every Store must share.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()

	t.Run("a project with nothing saved has no config", func(t *testing.T) {
		got, err := s.FindByProjectID(ctx, fx.Project(t))
		if err != nil || got != nil {
			t.Fatalf("got %v, %v", got, err)
		}
	})

	t.Run("upsert creates then replaces, keeping unknown keys", func(t *testing.T) {
		project := fx.Project(t)
		first := models.RestoreConfig(map[string]any{"claude": false, "copilot": true}, true)
		if err := s.Upsert(ctx, project, first); err != nil {
			t.Fatal(err)
		}
		got, _ := s.FindByProjectID(ctx, project)
		if got == nil || !reflect.DeepEqual(got.Apps(), map[string]bool{"claude": false, "copilot": true}) || !got.AllowOtherApps() {
			t.Fatalf("got %+v", got)
		}
		if err := s.Upsert(ctx, project, models.RestoreConfig(map[string]any{"codex": false}, false)); err != nil {
			t.Fatal(err)
		}
		got, _ = s.FindByProjectID(ctx, project)
		if !reflect.DeepEqual(got.Apps(), map[string]bool{"codex": false}) || got.AllowOtherApps() {
			t.Fatalf("got %+v", got)
		}
	})

	t.Run("revokes only the named clients' live sessions in the project", func(t *testing.T) {
		project := fx.Project(t)
		a := fx.AppSession(t, project, "https://a.example.com/client.json")
		fx.AppSession(t, project, "https://a.example.com/client.json")
		fx.AppSession(t, project, "https://b.example.com/client.json")
		fx.AppSession(t, fx.Project(t), "https://a.example.com/client.json")

		ids, err := s.FindActiveAppClientIDs(ctx, project)
		sort.Strings(ids)
		if err != nil || !reflect.DeepEqual(ids, []string{"https://a.example.com/client.json", "https://b.example.com/client.json"}) {
			t.Fatalf("client ids = %v, %v", ids, err)
		}
		if none, err := s.RevokeActiveByClientIDs(ctx, project, nil, time.Now()); err != nil || len(none) != 0 {
			t.Fatalf("empty revoke = %v, %v", none, err)
		}
		revoked, err := s.RevokeActiveByClientIDs(ctx, project, []string{"https://a.example.com/client.json"}, time.Now())
		if err != nil || len(revoked) != 2 || (revoked[0] != a && revoked[1] != a) {
			t.Fatalf("revoked = %v, %v", revoked, err)
		}
		ids, _ = s.FindActiveAppClientIDs(ctx, project)
		if !reflect.DeepEqual(ids, []string{"https://b.example.com/client.json"}) {
			t.Fatalf("after revoke = %v", ids)
		}
		again, _ := s.RevokeActiveByClientIDs(ctx, project, []string{"https://a.example.com/client.json"}, time.Now())
		if len(again) != 0 {
			t.Fatalf("revoked twice: %v", again)
		}
	})
}
