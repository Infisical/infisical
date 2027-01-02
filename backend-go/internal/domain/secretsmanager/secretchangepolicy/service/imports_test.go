package service_test

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/service"
)

type imports struct {
	list  []service.SecretImport
	paths map[string]string
	asked *bool
}

func (i *imports) FindSameProjectByEnvIDs(_ context.Context, envIDs []uuid.UUID, isReplication *bool) ([]service.SecretImport, error) {
	i.asked = isReplication
	var out []service.SecretImport
	for _, imp := range i.list {
		for _, id := range envIDs {
			if imp.EnvID == id {
				out = append(out, imp)
			}
		}
	}
	return out, nil
}

func (i *imports) FolderPaths(_ context.Context, _ string, folderIDs []string) (map[string]string, error) {
	out := map[string]string{}
	for _, id := range folderIDs {
		if p, ok := i.paths[id]; ok {
			out[id] = p
		}
	}
	return out, nil
}

func (i *imports) add(envID uuid.UUID, folderPath string) string {
	folderID := uuid.NewString()
	i.paths[folderID] = folderPath
	i.list = append(i.list, service.SecretImport{ID: uuid.NewString(), FolderID: folderID, EnvID: envID, EnvironmentSlug: "dev"})
	return i.list[len(i.list)-1].ID
}

func TestListImports(t *testing.T) {
	fx := setup(t)
	covered := fx.imports.add(fx.dev, "/app/x")
	fx.imports.add(fx.dev, "/other")
	fx.imports.add(fx.dev, "/app/hidden")
	fx.imports.add(uuid.New(), "/app/elsewhere")
	fx.perms.hiddenImports = map[string]bool{"dev:/app/hidden": true}
	replication := true
	got, err := fx.svc.ListImports(t.Context(), fx.actor, fx.glob.ID.String(), &replication)
	if err != nil || len(got) != 1 || got[0].ID != covered || got[0].SecretPath != "/app/x" || fx.imports.asked != &replication {
		t.Fatalf("imports %+v %v", got, err)
	}
	fx.imports.list = nil
	if got, err := fx.svc.ListImports(t.Context(), fx.actor, fx.glob.ID.String(), nil); err != nil || got == nil || len(got) != 0 {
		t.Fatalf("want empty list, got %+v %v", got, err)
	}
}

func TestListImportsRejections(t *testing.T) {
	fx := setup(t)
	if _, err := fx.svc.ListImports(t.Context(), fx.actor, uuid.NewString(), nil); statusOf(err) != 404 {
		t.Fatalf("want not found, got %v", err)
	}
	fx.perms.canRead = false
	if _, err := fx.svc.ListImports(t.Context(), fx.actor, fx.glob.ID.String(), nil); nameOf(err) != "PermissionDenied" {
		t.Fatalf("want forbidden, got %v", err)
	}
}
