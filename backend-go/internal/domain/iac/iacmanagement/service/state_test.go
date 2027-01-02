package service_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
)

// importState records a state version the way an import does, with the summary and state encrypted.
func (e *env) importState(t *testing.T, stack *models.Stack, previous int, summary *models.StateSummary, state string) models.StateVersionRecord {
	t.Helper()
	ctx := context.Background()
	version := models.NewStateVersion(models.NewStateVersionInput{
		ProjectID: projectID, StackID: stack.ID(), PreviousVersion: previous, Checksum: "sum", Lineage: "lineage",
		SizeBytes: len(state), Now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC),
	})
	st := e.fake.Stores()
	if err := st.StateVersions.Insert(ctx, &version, reversed([]byte(state)), reversed(summary.Serialize())); err != nil {
		t.Fatal(err)
	}
	if err := stack.RecordImportedState(nil, version.ID); err != nil {
		t.Fatal(err)
	}
	if err := st.Stacks.Save(ctx, stack); err != nil {
		t.Fatal(err)
	}
	return version
}

func TestStateOfStackWithoutStateIsNil(t *testing.T) {
	e := newEnv(t)
	stack := e.createStack(t, "network")
	state, err := e.svc(operator).CurrentState(context.Background(), e.user, store.StackRef{ProjectID: projectID, StackID: stack.ID()})
	if err != nil || state != nil {
		t.Fatalf("state = %v, err = %v", state, err)
	}
}

func TestStateSummaryMasksSensitiveVariableValues(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	stack := e.createStack(t, "network")
	ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
	if _, err := e.svc(operator).CreateVariable(ctx, e.user,
		terraformVariable(store.VariableScope{ProjectID: projectID}, "password", "hunter22", true)); err != nil {
		t.Fatal(err)
	}
	summary := models.NewStateSummary(nil, []models.StateOutput{{Name: "dsn", Type: "string", Value: "postgres://u:hunter22@db"}})
	e.importState(t, stack, 0, summary, `{"version":4}`)

	state, err := e.svc(operator).CurrentState(ctx, e.user, ref)
	if err != nil {
		t.Fatal(err)
	}
	if len(state.Outputs) != 1 || state.Outputs[0].Value == "postgres://u:hunter22@db" {
		t.Fatalf("outputs = %+v, want the password masked", state.Outputs)
	}
}

func TestStateVersionsListNewestFirstWithCurrent(t *testing.T) {
	e := newEnv(t)
	stack := e.createStack(t, "network")
	ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
	empty := models.NewStateSummary(nil, nil)
	e.importState(t, stack, 0, empty, "{}")
	second := e.importState(t, stack, 1, empty, "{}")

	page, err := e.svc(viewer).ListStateVersions(context.Background(), e.user, ref, 25, 0)
	if err != nil {
		t.Fatal(err)
	}
	if page.TotalCount != 2 || page.Versions[0].Version != 2 || *page.CurrentStateVersionID != second.ID {
		t.Fatalf("page = %+v", page)
	}
}

func TestRawStateNeedsReadRaw(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	stack := e.createStack(t, "network")
	ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
	version := e.importState(t, stack, 0, models.NewStateSummary(nil, nil), `{"version":4}`)

	_, _, err := e.svc(viewer).RawState(ctx, e.user, ref, version.ID)
	assertStatus(t, err, http.StatusForbidden, "")

	_, state, err := e.svc(operator).RawState(ctx, e.user, ref, version.ID)
	if err != nil || string(state) != `{"version":4}` {
		t.Fatalf("state = %q, err = %v", state, err)
	}

	missing := "00000000-0000-0000-0000-000000000000"
	_, _, err = e.svc(operator).RawState(ctx, e.user, ref, missing)
	assertStatus(t, err, http.StatusNotFound, "State version '"+missing+"' not found")
}

func TestImportStateMakesItCurrentAndRefusesTheSameFile(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	stack := e.createStack(t, "network")
	ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
	file := []byte(`{"version":4,"terraform_version":"1.5.7","serial":1,"lineage":"abc","outputs":{},"resources":[]}`)

	_, err := e.svc(viewer).ImportState(ctx, e.user, ref, file)
	assertStatus(t, err, http.StatusForbidden, "")

	imported, err := e.svc(operator).ImportState(ctx, e.user, ref, file)
	if err != nil {
		t.Fatal(err)
	}
	if imported.Version.Version != 1 || imported.ReplacedStateVersionID != nil || imported.Version.Lineage != "abc" {
		t.Fatalf("imported = %+v", imported)
	}

	_, err = e.svc(operator).ImportState(ctx, e.user, ref, file)
	assertStatus(t, err, http.StatusConflict, "This file is already the stack's current state")
	page, err := e.svc(operator).ListStateVersions(ctx, e.user, ref, 25, 0)
	if err != nil {
		t.Fatal(err)
	}
	if page.TotalCount != 1 || *page.CurrentStateVersionID != imported.Version.ID {
		t.Fatalf("page = %+v", page)
	}
}
