package service

import (
	"context"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/providers"
)

func (h *harness) createInput(name string) CreateInput {
	return CreateInput{
		Location: h.location(), Name: name, Type: models.ProviderSQLDatabase,
		Inputs: providers.Inputs{"host": "db.internal"}, DefaultTTL: "1h",
	}
}

func TestCreateStoresTheDynamicSecret(t *testing.T) {
	h := newHarness(t)

	result, err := h.svc.Create(context.Background(), h.actor, h.createInput("reporting"))
	if err != nil {
		t.Fatal(err)
	}
	if result.DynamicSecret.Name() != "reporting" || len(h.store.Fake.DynamicSecrets()) != 2 {
		t.Fatal("dynamic secret should be stored")
	}
}

func TestCreateRejections(t *testing.T) {
	cases := []struct {
		name    string
		setup   func(h *harness)
		in      func(h *harness) CreateInput
		status  int
		message string
	}{
		{
			name:    "without a plan",
			setup:   func(h *harness) { *h.licensed = false },
			status:  400,
			message: "Failed to create dynamic secret due to plan restriction. Upgrade plan to create dynamic secret.",
		},
		{
			name:   "without the create permission",
			setup:  func(h *harness) { h.ability.denied[ActionCreateRootCredential] = true },
			status: 403,
		},
		{
			name:    "duplicate name",
			in:      func(h *harness) CreateInput { return h.createInput("db") },
			status:  400,
			message: "Provided dynamic secret already exists under the folder",
		},
		{
			name: "unknown folder",
			in: func(h *harness) CreateInput {
				in := h.createInput("reporting")
				in.Environment = "prod"
				return in
			},
			status:  404,
			message: "Folder with path '/' in environment 'prod' not found",
		},
		{
			name: "deferred provider",
			in: func(h *harness) CreateInput {
				in := h.createInput("reporting")
				in.Type = models.ProviderSnowflake
				return in
			},
			status:  400,
			message: "Snowflake is not supported in this version",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			if tc.setup != nil {
				tc.setup(h)
			}
			in := h.createInput("reporting")
			if tc.in != nil {
				in = tc.in(h)
			}
			before := h.state()

			_, err := h.svc.Create(context.Background(), h.actor, in)
			assertStatus(t, err, tc.status, tc.message)
			h.assertUnchanged(t, before)
		})
	}
}

func TestUpdateRenamesTheDynamicSecret(t *testing.T) {
	h := newHarness(t)
	newName := "renamed"

	if _, err := h.svc.Update(context.Background(), h.actor, UpdateInput{Location: h.location(), Name: "db", NewName: &newName}); err != nil {
		t.Fatal(err)
	}
	if got := h.store.Fake.DynamicSecrets(); len(got) != 1 || got[0].Name != "renamed" {
		t.Fatalf("got %+v", got)
	}
}

func TestUpdateRejections(t *testing.T) {
	t.Run("without the edit permission", func(t *testing.T) {
		h := newHarness(t)
		h.ability.denied[ActionEditRootCredential] = true
		newName := "renamed"
		before := h.state()

		_, err := h.svc.Update(context.Background(), h.actor, UpdateInput{Location: h.location(), Name: "db", NewName: &newName})
		assertStatus(t, err, 403, "")
		h.assertUnchanged(t, before)
	})
	t.Run("without a plan", func(t *testing.T) {
		h := newHarness(t)
		*h.licensed = false
		newName := "renamed"
		before := h.state()

		_, err := h.svc.Update(context.Background(), h.actor, UpdateInput{Location: h.location(), Name: "db", NewName: &newName})
		assertStatus(t, err, 400, "Failed to update dynamic secret due to plan restriction. Upgrade plan to create dynamic secret.")
		h.assertUnchanged(t, before)
	})
	t.Run("rename onto an existing name", func(t *testing.T) {
		h := newHarness(t)
		if _, err := h.svc.Create(context.Background(), h.actor, h.createInput("other")); err != nil {
			t.Fatal(err)
		}
		newName := "other"
		before := h.state()

		_, err := h.svc.Update(context.Background(), h.actor, UpdateInput{Location: h.location(), Name: "db", NewName: &newName})
		assertStatus(t, err, 400, "Provided dynamic secret already exists under the folder")
		h.assertUnchanged(t, before)
	})
}

func TestDeleteWithoutLeasesRemovesTheDynamicSecret(t *testing.T) {
	h := newHarness(t)

	if _, err := h.svc.Delete(context.Background(), h.actor, DeleteInput{Location: h.location(), Name: "db"}); err != nil {
		t.Fatal(err)
	}
	if len(h.store.Fake.DynamicSecrets()) != 0 {
		t.Fatal("dynamic secret should be deleted")
	}
}

func TestDeleteWithLeasesQueuesPruning(t *testing.T) {
	h := newHarness(t)
	h.addLease(t, "entity-1")

	if _, err := h.svc.Delete(context.Background(), h.actor, DeleteInput{Location: h.location(), Name: "db"}); err != nil {
		t.Fatal(err)
	}
	got := h.store.Fake.DynamicSecrets()
	if len(got) != 1 || got[0].Status == nil || *got[0].Status != string(models.StatusDeleting) {
		t.Fatalf("dynamic secret should be marked deleting: %+v", got)
	}
	if len(h.revocations.pruned) != 1 || h.revocations.pruned[0] != h.ds.ID() {
		t.Fatalf("pruned %v", h.revocations.pruned)
	}
}

func TestDeleteRejectsWithoutThePermission(t *testing.T) {
	h := newHarness(t)
	h.addLease(t, "entity-1")
	h.ability.denied[ActionDeleteRootCredential] = true
	before := h.state()

	_, err := h.svc.Delete(context.Background(), h.actor, DeleteInput{Location: h.location(), Name: "db"})
	assertStatus(t, err, 403, "")
	h.assertUnchanged(t, before)
	if len(h.revocations.pruned) != 0 {
		t.Fatal("nothing should be pruned")
	}
}

func TestGetReportsAMissingDynamicSecret(t *testing.T) {
	h := newHarness(t)

	_, err := h.svc.Get(context.Background(), h.actor, GetInput{Location: h.location(), Name: "missing"})
	assertStatus(t, err, 404, "")
}
