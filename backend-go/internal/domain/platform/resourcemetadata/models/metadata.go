// Package models describes resource metadata: the key/value labels users attach to a secret, a
// certificate, a PAM account and so on.
//
// An entry is a value with no identity of its own, so it is a plain struct with a validating
// constructor instead of an entity with change methods: metadata is only ever written as a whole
// set for its owner.
package models

import (
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	maxKeyLength   = 255
	maxValueLength = 1020
)

// OwnerKind names the kind of resource a set of metadata belongs to.
type OwnerKind string

const (
	OwnerUser               OwnerKind = "user"
	OwnerIdentity           OwnerKind = "identity"
	OwnerSecret             OwnerKind = "secret"
	OwnerDynamicSecret      OwnerKind = "dynamicSecret"
	OwnerCertificate        OwnerKind = "certificate"
	OwnerCertificateRequest OwnerKind = "certificateRequest"
	OwnerPAMResource        OwnerKind = "pamResource"
	OwnerPAMAccount         OwnerKind = "pamAccount"
	OwnerPAMDomain          OwnerKind = "pamDomain"
	OwnerAgentVaultSession  OwnerKind = "agentVaultSession"
)

// Owner is the resource a set of metadata belongs to.
type Owner struct {
	Kind OwnerKind
	ID   uuid.UUID
	// RequestCreatedAt is the creation time of a certificate request. certificate_requests is
	// partitioned by it, so it is part of the reference; it is zero for every other kind.
	RequestCreatedAt time.Time
}

// Certificate is the Owner for a certificate.
func Certificate(id uuid.UUID) Owner { return Owner{Kind: OwnerCertificate, ID: id} }

// CertificateRequest is the Owner for a certificate request.
func CertificateRequest(id uuid.UUID, createdAt time.Time) Owner {
	return Owner{Kind: OwnerCertificateRequest, ID: id, RequestCreatedAt: createdAt}
}

// Entry is one label. Exactly one of Value and EncryptedValue is meaningful: an entry marked
// encrypted by the user stores only ciphertext.
type Entry struct {
	Key            string
	Value          string
	EncryptedValue []byte
}

// NewEntry trims and validates a plaintext label as the request schema does: a key of 1 to 255
// characters and a value of at most 1020.
func NewEntry(key, value string) (Entry, error) {
	key, value = strings.TrimSpace(key), strings.TrimSpace(value)
	if key == "" {
		return Entry{}, errutil.Invalid("String must contain at least 1 character(s)", "key")
	}
	if len([]rune(key)) > maxKeyLength {
		return Entry{}, errutil.Invalid("String must contain at most 255 character(s)", "key")
	}
	if len([]rune(value)) > maxValueLength {
		return Entry{}, errutil.Invalid("String must contain at most 1020 character(s)", "value")
	}
	return Entry{Key: key, Value: value}, nil
}

// Pair is a label whose value is known in plaintext.
type Pair struct {
	Key   string
	Value string
}

// Dedupe drops repeated key/value pairs, keeping the first of each.
func Dedupe(pairs []Pair) []Pair {
	seen := make(map[Pair]bool, len(pairs))
	unique := make([]Pair, 0, len(pairs))
	for _, pair := range pairs {
		if !seen[pair] {
			seen[pair] = true
			unique = append(unique, pair)
		}
	}
	return unique
}

// Combine says how several filters are combined.
type Combine string

const (
	MatchAll Combine = "and"
	MatchAny Combine = "or"
)

// Match reports whether metadata satisfies the filters (every one for MatchAll, at least one for
// MatchAny) and, when it does, the distinct pairs that matched.
func Match(combine Combine, filters, metadata []Pair) (matched []Pair, ok bool) {
	satisfied := 0
	for _, filter := range filters {
		found := false
		for _, pair := range metadata {
			if pair == filter {
				found = true
				matched = append(matched, pair)
			}
		}
		if found {
			satisfied++
		}
	}
	if satisfied == 0 || (combine == MatchAll && satisfied < len(filters)) {
		return nil, false
	}
	return Dedupe(matched), true
}

// InheritMissing returns the entries of replaced whose key own does not already use: what a renewed
// certificate takes over from the one it replaces.
func InheritMissing(own, replaced []Entry) []Entry {
	used := make(map[string]bool, len(own))
	for _, entry := range own {
		used[entry.Key] = true
	}
	var inherited []Entry
	for _, entry := range replaced {
		if !used[entry.Key] {
			inherited = append(inherited, entry)
		}
	}
	return inherited
}
