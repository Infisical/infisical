package models

import (
	"time"

	"github.com/google/uuid"
)

type ResourceKind string

const (
	ResourceSecret ResourceKind = "secret"
	ResourceFolder ResourceKind = "folder"
)

// Resource is one secret or subfolder of a folder at a point in its history.
type Resource struct {
	Kind ResourceKind
	// ID is the secret's or the subfolder's id, stable across versions.
	ID        uuid.UUID
	VersionID uuid.UUID
	// Name is the secret key or the folder name of that version.
	Name    string
	Version int
	// VersionIsText is set for resources read from a checkpoint, whose version the TS backend reports as a
	// string; replayed commits report it as a number. The compare response shows whichever it came from.
	VersionIsText bool
}

// ResourceChange is one change of a replayed commit, resolved to the resource version it adds or removes.
type ResourceChange struct {
	Type     ChangeType
	Resource Resource
}

type resourceKey struct {
	kind ResourceKind
	id   uuid.UUID
}

// State is the set of resources a folder holds, in the order they first appeared.
type State struct {
	order []resourceKey
	byKey map[resourceKey]Resource
}

// NewState starts from a checkpoint's resources.
func NewState(resources []Resource) *State {
	s := &State{byKey: map[resourceKey]Resource{}}
	for _, r := range resources {
		s.put(r)
	}
	return s
}

func (s *State) put(r Resource) {
	k := resourceKey{r.Kind, r.ID}
	if _, ok := s.byKey[k]; !ok {
		s.order = append(s.order, k)
	}
	s.byKey[k] = r
}

// Apply replays a commit: an add puts the version in place, a delete removes the resource.
func (s *State) Apply(changes []ResourceChange) {
	for _, c := range changes {
		switch c.Type {
		case ChangeAdd:
			s.put(c.Resource)
		case ChangeDelete:
			k := resourceKey{c.Resource.Kind, c.Resource.ID}
			if _, ok := s.byKey[k]; ok {
				delete(s.byKey, k)
				for i, o := range s.order {
					if o == k {
						s.order = append(s.order[:i], s.order[i+1:]...)
						break
					}
				}
			}
		}
	}
}

func (s *State) Resources() []Resource {
	out := make([]Resource, 0, len(s.order))
	for _, k := range s.order {
		out = append(out, s.byKey[k])
	}
	return out
}

func (s *State) Get(kind ResourceKind, id uuid.UUID) (Resource, bool) {
	r, ok := s.byKey[resourceKey{kind, id}]
	return r, ok
}

// HasID reports whether any resource, secret or folder, has the id.
func (s *State) HasID(id uuid.UUID) bool {
	_, secret := s.byKey[resourceKey{ResourceSecret, id}]
	_, folder := s.byKey[resourceKey{ResourceFolder, id}]
	return secret || folder
}

// DiffType is what applying a difference does to the resource.
type DiffType string

const (
	DiffCreate DiffType = "create"
	DiffUpdate DiffType = "update"
	DiffDelete DiffType = "delete"
)

// Difference is what it takes to move one resource from one folder state to another.
type Difference struct {
	Type DiffType
	// Resource is the target version; for a delete, the version being removed.
	Resource Resource
	// From is the version being replaced, for an update or a delete between two states.
	From *Resource
	// CommitNumber is the number of the target commit.
	CommitNumber int64
	// CreatedAt is the target commit's time, set on creates between two states.
	CreatedAt *time.Time
}

// AllAs lists every resource of target as a difference of one type, used when there is no current state.
func AllAs(target *State, diffType DiffType, commitNumber int64) []Difference {
	out := []Difference{}
	for _, r := range target.Resources() {
		out = append(out, Difference{Type: diffType, Resource: r, CommitNumber: commitNumber})
	}
	return out
}

// Compare lists what changes current into target: deletes and updates in current's order, then creates.
func Compare(current, target *State, commitNumber int64, commitCreatedAt time.Time) []Difference {
	out := []Difference{}
	for _, cur := range current.Resources() {
		tgt, ok := target.Get(cur.Kind, cur.ID)
		switch {
		case !ok:
			from := cur
			out = append(out, Difference{Type: DiffDelete, Resource: cur, From: &from, CommitNumber: commitNumber})
		case cur.VersionID != tgt.VersionID:
			from := cur
			out = append(out, Difference{Type: DiffUpdate, Resource: tgt, From: &from, CommitNumber: commitNumber})
		}
	}
	for _, tgt := range target.Resources() {
		if _, ok := current.Get(tgt.Kind, tgt.ID); !ok {
			at := commitCreatedAt
			out = append(out, Difference{Type: DiffCreate, Resource: tgt, CommitNumber: commitNumber, CreatedAt: &at})
		}
	}
	return out
}
