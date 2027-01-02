package service_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
)

var repositorySettings = models.VcsSettings{
	AppConnectionID: "7b1c6a40-31e6-4d6e-9c4c-0f7e2a0f4d11", Repository: "acme/infra", Branch: "main",
	SpeculativePlansEnabled: true, PostPlanComments: true,
}

func TestConnectRepositoryCreatesThenUpdates(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	if c, err := e.svc(operator).VcsConnection(ctx, e.user, projectID); err != nil || c != nil {
		t.Fatalf("connection = %v, err = %v", c, err)
	}
	created, err := e.svc(operator).ConnectRepository(ctx, e.user, projectID, repositorySettings)
	if err != nil {
		t.Fatal(err)
	}
	changed := repositorySettings
	changed.Branch = "release"
	updated, err := e.svc(operator).ConnectRepository(ctx, e.user, projectID, changed)
	if err != nil {
		t.Fatal(err)
	}
	if updated.ID() != created.ID() || updated.Branch() != "release" {
		t.Fatalf("updated = %+v", updated.Record())
	}
}

func TestConnectRepositoryRefusesViewerAndLeavesNoConnection(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	_, err := e.svc(viewer).ConnectRepository(ctx, e.user, projectID, repositorySettings)
	assertStatus(t, err, http.StatusForbidden, "")
	if c, _ := e.fake.Stores().VcsConnections.FindByProjectID(ctx, projectID); c != nil {
		t.Fatal("a connection was saved")
	}
}

func TestConnectRepositoryRefusesBadRepositoryName(t *testing.T) {
	e := newEnv(t)
	bad := repositorySettings
	bad.Repository = "not-a-repo"
	_, err := e.svc(operator).ConnectRepository(context.Background(), e.user, projectID, bad)
	assertStatus(t, err, http.StatusBadRequest, "'not-a-repo' is not a repository name like owner/name")
}

func TestDisconnectRepository(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	_, err := e.svc(operator).DisconnectRepository(ctx, e.user, projectID)
	assertStatus(t, err, http.StatusNotFound, "This project has no repository connected")

	if _, err := e.svc(operator).ConnectRepository(ctx, e.user, projectID, repositorySettings); err != nil {
		t.Fatal(err)
	}
	_, err = e.svc(viewer).DisconnectRepository(ctx, e.user, projectID)
	assertStatus(t, err, http.StatusForbidden, "")
	if c, _ := e.fake.Stores().VcsConnections.FindByProjectID(ctx, projectID); c == nil {
		t.Fatal("viewer disconnected the repository")
	}
	if _, err := e.svc(operator).DisconnectRepository(ctx, e.user, projectID); err != nil {
		t.Fatal(err)
	}
}
