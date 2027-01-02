package models

import (
	"reflect"
	"testing"
)

func ptr(s string) *string { return &s }

func TestFolderTree(t *testing.T) {
	tree := NewFolderTree([]Folder{
		{ID: "root", EnvID: "dev", Environment: "dev", Name: "root"},
		{ID: "a", ParentID: ptr("root"), EnvID: "dev", Environment: "dev", Name: "a"},
		{ID: "b", ParentID: ptr("a"), EnvID: "dev", Environment: "dev", Name: "b"},
		{ID: "rep", ParentID: ptr("a"), EnvID: "dev", Environment: "dev", Name: ReplicationFolderPrefix + "imp", IsReserved: true},
		{ID: "orphan", ParentID: ptr("gone"), EnvID: "dev", Environment: "dev", Name: "o"},
		{ID: "prodRoot", EnvID: "prod", Environment: "prod", Name: "root"},
	})
	if got := tree.PathOf("b"); got != "/a/b" {
		t.Fatalf("PathOf(b) = %q", got)
	}
	if got := tree.PathOf("orphan"); got != "/o" {
		t.Fatalf("PathOf(orphan) = %q", got)
	}
	if id, ok := tree.FolderAt("dev", "a/b/"); !ok || id != "b" {
		t.Fatalf("FolderAt = %q %v", id, ok)
	}
	if got := tree.Subtree("a"); !reflect.DeepEqual(got, []string{"a", "b"}) {
		t.Fatalf("Subtree(a) = %v", got)
	}
	if got := tree.Subtree("root"); !reflect.DeepEqual(got, []string{"root", "a", "b", "orphan"}) {
		t.Fatalf("Subtree(root) = %v", got)
	}
	if id, ok := tree.byID["rep"].ReplicationImportID(); !ok || id != "imp" {
		t.Fatalf("ReplicationImportID = %q %v", id, ok)
	}
}

func TestNormalizeSecretPath(t *testing.T) {
	for in, want := range map[string]string{"/": "/", "": "/", "a/": "/a", "/a/b": "/a/b"} {
		if got := NormalizeSecretPath(in); got != want {
			t.Errorf("NormalizeSecretPath(%q) = %q, want %q", in, got, want)
		}
	}
}
