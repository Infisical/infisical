package service_test

import (
	"fmt"
	"reflect"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/service"
)

func TestUpdateManyRenamesEveryFolder(t *testing.T) {
	f := newFixture(t)
	a := f.create(t, "/", "a")
	f.create(t, "/", "b")
	f.create(t, "/a", "child")
	f.world.events = nil

	desc := "docs"
	res, err := f.svc.UpdateMany(t.Context(), actor, service.UpdateManyInput{ProjectID: projectID, Folders: []service.BatchEntry{
		{Environment: "dev", Path: "/", IDOrName: a.ID().String(), Name: "x", Description: &desc},
		{Environment: "dev", Path: "/", IDOrName: "b", Name: "b"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if res.ProjectID != projectID || res.OldFolders[0].Name() != "a" || res.NewFolders[0].Name() != "x" || *res.NewFolders[0].Description() != "docs" {
		t.Fatalf("result = %+v", res)
	}
	if got := f.paths(t); !reflect.DeepEqual(got, []string{"/", "/b", "/x", "/x/child"}) {
		t.Fatalf("paths = %v", got)
	}
	if len(f.world.events) != 1 || f.world.events[0].PreviousSecretPath != "/a" || f.world.events[0].SecretPath != "/x" {
		t.Fatalf("events = %+v", f.world.events)
	}
}

func TestUpdateManyRejectionsLeaveEveryFolderUnchanged(t *testing.T) {
	f := newFixture(t)
	a := f.create(t, "/", "a")
	f.create(t, "/", "taken")
	before := f.paths(t)
	rename := service.BatchEntry{Environment: "dev", Path: "/", IDOrName: a.ID().String(), Name: "renamed"}

	_, err := f.svc.UpdateMany(t.Context(), actor, service.UpdateManyInput{ProjectID: projectID, Folders: []service.BatchEntry{
		rename, {Environment: "dev", Path: "/", IDOrName: "taken", Name: "renamed"},
	}})
	f.rejects(t, before, err, 400, "Folder with specified name already exists")

	missing := uuid.NewString()
	_, err = f.svc.UpdateMany(t.Context(), actor, service.UpdateManyInput{ProjectID: projectID, Folders: []service.BatchEntry{
		rename, {Environment: "dev", Path: "/", IDOrName: missing, Name: "new"},
	}})
	f.rejects(t, before, err, 404, fmt.Sprintf("Folder with id '%s' in environment with slug 'dev' not found", missing))

	_, err = f.svc.UpdateMany(t.Context(), actor, service.UpdateManyInput{ProjectID: projectID, Folders: []service.BatchEntry{
		{Environment: "dev", Path: "/nope", IDOrName: "a", Name: "new"},
	}})
	f.rejects(t, before, err, 404, "Folder with path '/nope' in environment with slug 'dev' not found")

	f.world.denied = map[service.Action]bool{service.ActionEdit: true}
	_, err = f.svc.UpdateMany(t.Context(), actor, service.UpdateManyInput{ProjectID: projectID, Folders: []service.BatchEntry{rename}})
	f.rejects(t, before, err, 403, "You are not allowed to edit on secret-folders")
}
