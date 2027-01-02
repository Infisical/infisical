package service_test

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/service"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
)

func terraformVariable(scope store.VariableScope, key, value string, sensitive bool) service.NewVariableInput {
	return service.NewVariableInput{Scope: scope, Value: value, Attributes: models.VariableAttributes{
		Key: key, Category: models.VariableCategoryTerraform, IsSensitive: sensitive,
	}}
}

func (e *env) variableKeys(t *testing.T, scope store.VariableScope) []string {
	t.Helper()
	variables, err := e.fake.Stores().Variables.ListByScope(context.Background(), scope)
	if err != nil {
		t.Fatal(err)
	}
	keys := make([]string, len(variables))
	for i, v := range variables {
		keys[i] = v.Key()
	}
	return keys
}

func TestVariableCreateStoresEncryptedAndReturnsValue(t *testing.T) {
	e := newEnv(t)
	scope := store.VariableScope{ProjectID: projectID}
	view, err := e.svc(operator).CreateVariable(context.Background(), e.user, terraformVariable(scope, "region", "us-east-1", false))
	if err != nil {
		t.Fatal(err)
	}
	if view.Value == nil || *view.Value != "us-east-1" {
		t.Fatalf("value = %v", view.Value)
	}
	if string(view.Variable.EncryptedValue()) != "1-tsae-su" {
		t.Fatalf("stored value = %q, want it encrypted", view.Variable.EncryptedValue())
	}
}

func TestVariableSensitiveValueIsNeverReturned(t *testing.T) {
	e := newEnv(t)
	scope := store.VariableScope{ProjectID: projectID}
	view, err := e.svc(operator).CreateVariable(context.Background(), e.user, terraformVariable(scope, "token", "secret", true))
	if err != nil {
		t.Fatal(err)
	}
	if view.Value != nil {
		t.Fatal("create returned a sensitive value")
	}
	views, err := e.svc(operator).ListVariables(context.Background(), e.user, scope)
	if err != nil {
		t.Fatal(err)
	}
	if len(views) != 1 || views[0].Value != nil {
		t.Fatalf("list = %+v, want one variable without its value", views)
	}
}

func TestVariableRefusesViewerAndEnvironmentWithoutManage(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	scope := store.VariableScope{ProjectID: projectID}

	_, err := e.svc(viewer).CreateVariable(ctx, e.user, terraformVariable(scope, "region", "x", false))
	assertStatus(t, err, http.StatusForbidden, "")

	terraformOnly := grants{}
	for k, v := range operator {
		terraformOnly[k] = v
	}
	delete(terraformOnly, service.SubjectVariables+":"+service.ActionManageEnvironment)
	in := terraformVariable(scope, "AWS_REGION", "x", false)
	in.Attributes.Category = models.VariableCategoryEnvironment
	_, err = e.svc(terraformOnly).CreateVariable(ctx, e.user, in)
	assertStatus(t, err, http.StatusForbidden, "")

	if keys := e.variableKeys(t, scope); len(keys) != 0 {
		t.Fatalf("variables = %v, want none", keys)
	}
}

func TestVariableRefusesOversizedValue(t *testing.T) {
	e := newEnv(t)
	scope := store.VariableScope{ProjectID: projectID}
	_, err := e.svc(operator).CreateVariable(context.Background(), e.user,
		terraformVariable(scope, "big", strings.Repeat("a", models.VariableMaxValueBytes+1), false))
	assertStatus(t, err, http.StatusBadRequest, "A variable value cannot be larger than 256 KB")
	if keys := e.variableKeys(t, scope); len(keys) != 0 {
		t.Fatalf("variables = %v, want none", keys)
	}
}

func TestVariableRefusesScopeValueTotal(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	scope := store.VariableScope{ProjectID: projectID}
	value := strings.Repeat("a", models.VariableMaxValueBytes)
	for i := range 16 {
		if _, err := e.svc(operator).CreateVariable(ctx, e.user, terraformVariable(scope, "v"+string(rune('a'+i)), value, false)); err != nil {
			t.Fatal(err)
		}
	}
	_, err := e.svc(operator).CreateVariable(ctx, e.user, terraformVariable(scope, "one_more", "x", false))
	assertStatus(t, err, http.StatusTooManyRequests,
		"This would bring the project's variable values to 4.1 MB. A project's variable values can total at most 4 MB.")
	if keys := e.variableKeys(t, scope); len(keys) != 16 {
		t.Fatalf("variables = %d, want 16", len(keys))
	}
}

func TestVariableOnMissingStackIsNotFound(t *testing.T) {
	e := newEnv(t)
	missing := "00000000-0000-0000-0000-000000000000"
	_, err := e.svc(operator).ListVariables(context.Background(), e.user, store.VariableScope{ProjectID: projectID, StackID: &missing})
	assertStatus(t, err, http.StatusNotFound, "Stack '"+missing+"' not found")
}

func TestVariableUpdateAndDelete(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	stack := e.createStack(t, "network")
	stackID := stack.ID()
	scope := store.VariableScope{ProjectID: projectID, StackID: &stackID}
	created, err := e.svc(operator).CreateVariable(ctx, e.user, terraformVariable(scope, "region", "us-east-1", false))
	if err != nil {
		t.Fatal(err)
	}

	value := "eu-west-1"
	updated, err := e.svc(operator).UpdateVariable(ctx, e.user, scope, created.Variable.ID(), service.VariableUpdate{Value: &value})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Value == nil || *updated.Value != value {
		t.Fatalf("value = %v", updated.Value)
	}

	_, err = e.svc(viewer).DeleteVariable(ctx, e.user, scope, created.Variable.ID())
	assertStatus(t, err, http.StatusForbidden, "")
	if keys := e.variableKeys(t, scope); len(keys) != 1 {
		t.Fatal("viewer deleted the variable")
	}

	if _, err := e.svc(operator).DeleteVariable(ctx, e.user, scope, created.Variable.ID()); err != nil {
		t.Fatal(err)
	}
	_, err = e.svc(operator).DeleteVariable(ctx, e.user, scope, created.Variable.ID())
	assertStatus(t, err, http.StatusNotFound, "Variable '"+created.Variable.ID()+"' not found")
}

func TestVariableSensitiveCannotBeUnmarkedWithoutNewValue(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	scope := store.VariableScope{ProjectID: projectID}
	created, err := e.svc(operator).CreateVariable(ctx, e.user, terraformVariable(scope, "token", "secret", true))
	if err != nil {
		t.Fatal(err)
	}
	no := false
	_, err = e.svc(operator).UpdateVariable(ctx, e.user, scope, created.Variable.ID(), service.VariableUpdate{IsSensitive: &no})
	assertStatus(t, err, http.StatusBadRequest, "A sensitive variable can only be made non-sensitive together with a new value")
	stored, _ := e.fake.Stores().Variables.FindByID(ctx, scope, created.Variable.ID())
	if !stored.IsSensitive() {
		t.Fatal("variable is no longer sensitive")
	}
}
