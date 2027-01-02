package service_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/github"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/service"
)

const codespacesOnServer = "Codespaces secrets are not available on GitHub Enterprise Server. Choose the Actions or Dependabot secret type, or use a GitHub.com connection."

func gitHubInput(e *env, secretType string) service.CreateInput {
	e.conn.App = "github"
	in := createInput(e, "github-sync")
	in.Destination = models.DestinationGitHub
	in.DestinationConfig = map[string]any{"scope": "repository", "owner": "acme", "repo": "app", "secretType": secretType}
	return in
}

func TestCreateRefusesCodespacesOnGitHubServer(t *testing.T) {
	e := newEnv(t, allowAll())
	e.creds.raw = json.RawMessage(`{"instanceType":"server"}`)
	before := e.store.Snapshot()
	_, err := e.svc.Create(context.Background(), e.actor, gitHubInput(e, "codespaces"))
	assertError(t, err, 400, codespacesOnServer)
	assertUnchanged(t, e, before)
	if len(e.jobs.synced) != 0 {
		t.Fatal("queued a sync on rejection")
	}

	if _, err := e.svc.Create(context.Background(), e.actor, gitHubInput(e, "dependabot")); err != nil {
		t.Fatalf("dependabot on server: %v", err)
	}
}

func TestCreateAllowsCodespacesOnGitHubCloud(t *testing.T) {
	e := newEnv(t, allowAll())
	e.creds.raw = json.RawMessage(`{"instanceType":"cloud"}`)
	if _, err := e.svc.Create(context.Background(), e.actor, gitHubInput(e, "codespaces")); err != nil {
		t.Fatal(err)
	}
}

func TestUpdateRefusesCodespacesOnGitHubServer(t *testing.T) {
	e := newEnv(t, allowAll())
	e.creds.raw = json.RawMessage(`{"instanceType":"server"}`)
	sync, err := e.svc.Create(context.Background(), e.actor, gitHubInput(e, "actions"))
	if err != nil {
		t.Fatal(err)
	}
	before := e.store.Snapshot()
	_, err = e.svc.Update(context.Background(), e.actor, service.UpdateInput{
		ID: sync.ID(), Destination: models.DestinationGitHub,
		DestinationConfig: map[string]any{"scope": "repository", "owner": "acme", "repo": "app", "secretType": "codespaces"},
	})
	assertError(t, err, 400, codespacesOnServer)
	assertUnchanged(t, e, before)
}
