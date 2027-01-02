package service_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/service"
)

func externalInfisicalInput(e *env, options map[string]any) service.CreateInput {
	in := createInput(e, "external")
	in.Destination = models.DestinationExternalInfisical
	in.DestinationConfig = map[string]any{"projectId": "p", "environment": "prod", "secretPath": "/"}
	in.SyncOptions = options
	return in
}

func githubInput(e *env, secretType string) service.CreateInput {
	e.conn.App = "github"
	in := createInput(e, "github")
	in.Destination = models.DestinationGitHub
	in.DestinationConfig = map[string]any{"scope": "repository", "owner": "o", "repo": "r", "secretType": secretType}
	return in
}

func assertNoSyncs(t *testing.T, e *env) {
	t.Helper()
	if n, err := e.store.CountByProject(context.Background(), projectID); err != nil || n != 0 {
		t.Fatalf("syncs in project = %d (%v), want 0", n, err)
	}
}

func TestCreateDropsKeySchemaForDestinationsWithoutOne(t *testing.T) {
	e := newEnv(t, allowAll())
	sync, err := e.svc.Create(context.Background(), e.actor, externalInfisicalInput(e, map[string]any{
		"initialSyncBehavior": "overwrite-destination", "keySchema": "INFISICAL_{{secretKey}}",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := sync.SyncOptions()["keySchema"]; ok {
		t.Fatalf("sync options = %v, want keySchema dropped", sync.SyncOptions())
	}
}

func TestCreateRejectsNonStringKeySchemaForDestinationsWithoutOne(t *testing.T) {
	e := newEnv(t, allowAll())
	_, err := e.svc.Create(context.Background(), e.actor, externalInfisicalInput(e, map[string]any{
		"initialSyncBehavior": "overwrite-destination", "keySchema": float64(1),
	}))
	assertInvalid(t, err)
	assertNoSyncs(t, e)
}

func TestCreateRejectsCodespacesOnGitHubServer(t *testing.T) {
	e := newEnv(t, allowAll())
	*e.revealed = json.RawMessage(`{"instanceType":"server"}`)
	_, err := e.svc.Create(context.Background(), e.actor, githubInput(e, "codespaces"))
	assertError(t, err, 400, "Codespaces secrets are not available on GitHub Enterprise Server. Choose the Actions or Dependabot secret type, or use a GitHub.com connection.")
	assertNoSyncs(t, e)
}

func TestCreateAllowsActionsOnGitHubServer(t *testing.T) {
	e := newEnv(t, allowAll())
	*e.revealed = json.RawMessage(`{"instanceType":"server"}`)
	if _, err := e.svc.Create(context.Background(), e.actor, githubInput(e, "actions")); err != nil {
		t.Fatal(err)
	}
}

func TestUpdateToCodespacesOnGitHubServerIsRejected(t *testing.T) {
	e := newEnv(t, allowAll())
	*e.revealed = json.RawMessage(`{"instanceType":"server"}`)
	created, err := e.svc.Create(context.Background(), e.actor, githubInput(e, "actions"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = e.svc.Update(context.Background(), e.actor, service.UpdateInput{
		Destination: models.DestinationGitHub, ID: created.ID(),
		DestinationConfig: map[string]any{"scope": "repository", "owner": "o", "repo": "r", "secretType": "codespaces"},
	})
	assertError(t, err, 400, "Codespaces secrets are not available on GitHub Enterprise Server. Choose the Actions or Dependabot secret type, or use a GitHub.com connection.")
	stored, _ := e.store.FindByID(context.Background(), created.ID())
	if stored.DestinationConfig()["secretType"] != "actions" {
		t.Fatalf("stored config = %v", stored.DestinationConfig())
	}
}
