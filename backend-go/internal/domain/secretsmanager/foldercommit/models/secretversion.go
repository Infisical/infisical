package models

import (
	"slices"

	"github.com/google/uuid"
)

// SecretVersionContent is what a user sees of one secret version, decrypted. Two versions with the same
// content make an update that changed nothing.
type SecretVersionContent struct {
	Key           string
	Value         string
	Comment       string
	SkipMultiline *bool
	// Metadata is the version's metadata entries as stored (a JSON array of objects), nil when not an array.
	Metadata []map[string]any
	TagIDs   []uuid.UUID
}

// SameAs compares like the TS backend: metadata entries match when they hold the same keys with equal
// primitive values, in any order; tags match as sets.
func (c SecretVersionContent) SameAs(o SecretVersionContent) bool {
	if c.Key != o.Key || c.Value != o.Value || c.Comment != o.Comment || !sameBoolPtr(c.SkipMultiline, o.SkipMultiline) {
		return false
	}
	if len(c.Metadata) != len(o.Metadata) || len(c.TagIDs) != len(o.TagIDs) {
		return false
	}
	for _, a := range c.Metadata {
		if !slices.ContainsFunc(o.Metadata, func(b map[string]any) bool { return sameEntry(a, b) }) {
			return false
		}
	}
	for _, id := range c.TagIDs {
		if !slices.Contains(o.TagIDs, id) {
			return false
		}
	}
	return true
}

func sameBoolPtr(a, b *bool) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// sameEntry mirrors a shallow === comparison: nested objects and arrays never compare equal.
func sameEntry(a, b map[string]any) bool {
	if len(a) != len(b) {
		return false
	}
	for k, va := range a {
		vb, ok := b[k]
		if !ok || !samePrimitive(va, vb) {
			return false
		}
	}
	return true
}

func samePrimitive(a, b any) bool {
	switch a.(type) {
	case map[string]any, []any:
		return false
	}
	switch b.(type) {
	case map[string]any, []any:
		return false
	}
	return a == b
}
