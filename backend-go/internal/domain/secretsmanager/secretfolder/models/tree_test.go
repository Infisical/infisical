package models_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
)

// builds root -> {a -> {b -> {c}, b2}, ab}
func fixture() (*models.Tree, map[string]*models.Folder) {
	env := uuid.New()
	root := models.Restore(models.Record{ID: uuid.New(), Name: "root", EnvID: env})
	byName := map[string]*models.Folder{"root": root}
	add := func(name, parent string) {
		p := byName[parent].ID()
		byName[name] = models.Restore(models.Record{ID: uuid.New(), Name: name, EnvID: env, ParentID: &p})
	}
	add("a", "root")
	add("ab", "root")
	add("b", "a")
	add("b2", "a")
	add("c", "b")
	all := make([]*models.Folder, 0, len(byName))
	for _, f := range byName {
		all = append(all, f)
	}
	return models.NewTree(all), byName
}

func TestTreePath(t *testing.T) {
	tree, f := fixture()
	cases := map[string]string{"root": "/", "a": "/a", "b": "/a/b", "c": "/a/b/c", "b2": "/a/b2", "ab": "/ab"}
	for name, want := range cases {
		got, err := tree.Path(f[name].ID())
		if err != nil || got != want {
			t.Errorf("Path(%s) = %q, %v; want %q", name, got, err, want)
		}
	}
}

func TestTreePathRejectsDepthOver20(t *testing.T) {
	env := uuid.New()
	root := models.Restore(models.Record{ID: uuid.New(), Name: "root", EnvID: env})
	all, parent := []*models.Folder{root}, root.ID()
	for range 21 {
		p := parent
		f := models.Restore(models.Record{ID: uuid.New(), Name: "n", EnvID: env, ParentID: &p})
		all, parent = append(all, f), f.ID()
	}
	if _, err := models.NewTree(all).Path(parent); err == nil {
		t.Fatal("expected depth error")
	}
}

func TestTreeResolve(t *testing.T) {
	tree, f := fixture()
	cases := []struct {
		path string
		want *models.Folder
	}{
		{"/", f["root"]}, {"/a", f["a"]}, {"/a/b/c", f["c"]}, {"/a/b2", f["b2"]}, {"/ab", f["ab"]},
		{"/x", nil}, {"/a/b/x", nil}, {"/a/b/c/d", nil},
	}
	for _, c := range cases {
		if got := tree.Resolve(models.Segments(c.path)); got != c.want {
			t.Errorf("Resolve(%s) = %v, want %v", c.path, got, c.want)
		}
	}
	if models.NewTree(nil).Resolve(nil) != nil {
		t.Error("empty tree resolved a folder")
	}
}

func TestTreeClosest(t *testing.T) {
	tree, f := fixture()
	cases := map[string]*models.Folder{
		"/": f["root"], "/a/b/c": f["c"], "/x": f["root"], "/a/x": f["a"], "/a/b/x/y": f["b"], "/a/b/c/d/e": f["c"],
	}
	for path, want := range cases {
		if got := tree.Closest(models.Segments(path)); got != want {
			t.Errorf("Closest(%s) = %v, want %v", path, got, want)
		}
	}
}

func TestValidName(t *testing.T) {
	for name, want := range map[string]bool{"abc": true, "a-b_C9": true, "": false, "a b": false, "a/b": false, "a.b": false} {
		if models.ValidName(name) != want {
			t.Errorf("ValidName(%q) != %v", name, want)
		}
	}
}
