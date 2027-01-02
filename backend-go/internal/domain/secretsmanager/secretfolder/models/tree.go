package models

import (
	"fmt"
	"sort"

	"github.com/google/uuid"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"

	"github.com/infisical/api/internal/platform/errutil"
)

// Tree is every folder of one environment, linked by parent.
type Tree struct {
	root     *Folder
	byID     map[uuid.UUID]*Folder
	children map[uuid.UUID][]*Folder
}

// NewTree links the folders of one environment. The root is the first folder without a parent,
// as the TS resolver picks it.
func NewTree(folders []*Folder) *Tree {
	t := &Tree{byID: make(map[uuid.UUID]*Folder, len(folders)), children: map[uuid.UUID][]*Folder{}}
	for _, f := range folders {
		t.byID[f.ID()] = f
		if f.IsRoot() {
			if t.root == nil {
				t.root = f
			}
			continue
		}
		t.children[*f.ParentID()] = append(t.children[*f.ParentID()], f)
	}
	return t
}

// Root is the environment's root folder, nil for an environment without folders.
func (t *Tree) Root() *Folder { return t.root }

// Find returns the folder with id, nil when it is not in this environment.
func (t *Tree) Find(id uuid.UUID) *Folder { return t.byID[id] }

// Resolve returns the folder at segments, nil when any segment is missing.
func (t *Tree) Resolve(segments []string) *Folder {
	current := t.root
	for _, segment := range segments {
		if current == nil {
			return nil
		}
		current = t.child(current.ID(), segment)
	}
	return current
}

// Closest returns the deepest existing folder along segments.
func (t *Tree) Closest(segments []string) *Folder {
	current := t.root
	if current == nil {
		return nil
	}
	for _, segment := range segments {
		next := t.child(current.ID(), segment)
		if next == nil {
			return current
		}
		current = next
	}
	return current
}

func (t *Tree) child(parentID uuid.UUID, name string) *Folder {
	for _, c := range t.children[parentID] {
		if c.Name() == name {
			return c
		}
	}
	return nil
}

// Path returns the absolute path of the folder with id. A folder whose parent is missing is
// treated as sitting under the root.
func (t *Tree) Path(id uuid.UUID) (string, error) {
	f := t.byID[id]
	if f == nil {
		return "", errutil.NotFound(fmt.Sprintf("Folder with ID '%s' not found", id))
	}
	if f.IsRoot() {
		return "/", nil
	}
	p := ""
	for depth := 0; ; depth++ {
		if depth > MaxDepth {
			return "", errutil.InternalServer(fmt.Sprintf("Maximum folder depth of %d exceeded", MaxDepth))
		}
		p = "/" + f.Name() + p
		parent := t.byID[*f.ParentID()]
		if parent == nil || parent.IsRoot() {
			return p, nil
		}
		f = parent
	}
}

// Located is a folder with its path relative to the folder a walk started from.
type Located struct {
	Folder *Folder
	Path   string
	Depth  int
}

// Subtree returns the folder with id at "/" and every non-reserved folder below it, ordered by
// depth and then by name as the TS findByEnvsDeep sorts them.
func (t *Tree) Subtree(id uuid.UUID, descending bool) []Located {
	start := t.byID[id]
	if start == nil {
		return nil
	}
	var out []Located
	var walk func(f *Folder, p string, depth int)
	walk = func(f *Folder, p string, depth int) {
		out = append(out, Located{Folder: f, Path: p, Depth: depth})
		for _, c := range t.children[f.ID()] {
			if c.IsReserved() {
				continue
			}
			walk(c, JoinPath(p, c.Name()), depth+1)
		}
	}
	walk(start, "/", 0)
	SortByDepthAndName(out, descending)
	return out
}

var nameCollator = collate.New(language.English)

// SortByDepthAndName orders folders by depth, then name (locale-aware), then id.
func SortByDepthAndName(folders []Located, descending bool) {
	sort.SliceStable(folders, func(i, j int) bool {
		a, b := folders[i], folders[j]
		if a.Depth != b.Depth {
			return a.Depth < b.Depth
		}
		if cmp := nameCollator.CompareString(a.Folder.Name(), b.Folder.Name()); cmp != 0 {
			if descending {
				return cmp > 0
			}
			return cmp < 0
		}
		return a.Folder.ID().String() < b.Folder.ID().String()
	})
}
