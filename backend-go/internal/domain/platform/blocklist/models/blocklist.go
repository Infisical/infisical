// Package models holds Infisical Cloud's blocklist of organizations and users.
// Spec: backend/src/domains/platform/blocklist/ee/models/blocklist.ts.
//
// The License Server publishes the list; every process keeps a copy and checks it on every request,
// so the list is indexed once when it is built and never changes afterwards.
package models

import (
	"strings"
	"time"
)

// EntryType is what a blocklist entry's value identifies.
type EntryType string

const (
	EntryTypeOrgID       EntryType = "org_id"
	EntryTypeUserID      EntryType = "user_id"
	EntryTypeEmail       EntryType = "email"
	EntryTypeEmailDomain EntryType = "email_domain"
)

// Valid reports whether t is an entry type this version understands.
func (t EntryType) Valid() bool {
	switch t {
	case EntryTypeOrgID, EntryTypeUserID, EntryTypeEmail, EntryTypeEmailDomain:
		return true
	}
	return false
}

// Entry is one blocked organization, user, email or email domain.
type Entry struct {
	ID    string
	Type  EntryType
	Value string
	// Message replaces the default refusal text when set.
	Message string
	// ExpiresAt is nil for a block with no end.
	ExpiresAt *time.Time
}

// Scope says whether a block applies to the user or to the organization.
type Scope string

const (
	ScopeOrganization Scope = "organization"
	ScopeUser         Scope = "user"
)

// Match is the block that applies to a subject.
type Match struct {
	Scope   Scope
	Message string
}

// Subject is who a request is made by.
type Subject struct {
	// OrgIDs holds the organization and its root, so blocking a root organization also blocks its sub-organizations.
	OrgIDs []string
	UserID string
	Email  string
}

const (
	defaultUserMessage = "Access to Infisical has been restricted for this account. Contact support@infisical.com if you believe this is a mistake."
	defaultOrgMessage  = "Access to this organization has been restricted. Contact support@infisical.com if you believe this is a mistake."
)

type entryKey struct {
	entryType EntryType
	value     string
}

// Blocklist is an immutable, indexed copy of the published list.
type Blocklist struct {
	entries []Entry
	index   map[entryKey]Entry
}

// Empty is the list that blocks nobody.
func Empty() *Blocklist { return Restore(nil) }

// Restore indexes entries. A later entry with the same type and value replaces an earlier one.
func Restore(entries []Entry) *Blocklist {
	index := make(map[entryKey]Entry, len(entries))
	for _, entry := range entries {
		if !entry.Type.Valid() {
			continue
		}
		index[entryKey{entry.Type, strings.ToLower(entry.Value)}] = entry
	}
	return &Blocklist{entries: append([]Entry(nil), entries...), index: index}
}

// Size is the number of entries, expired ones included.
func (b *Blocklist) Size() int { return len(b.entries) }

// Entries returns a copy of the list.
func (b *Blocklist) Entries() []Entry { return append([]Entry(nil), b.entries...) }

// FindBlock returns the block that applies to subject at now, or nil. A user match wins over an
// organization match: it follows the user to every organization, so it is the reason to show.
func (b *Blocklist) FindBlock(subject Subject, now time.Time) *Match {
	if len(b.entries) == 0 {
		return nil
	}
	email := strings.ToLower(strings.TrimSpace(subject.Email))
	if subject.UserID != "" {
		if entry, ok := b.activeEntry(EntryTypeUserID, subject.UserID, now); ok {
			return toMatch(ScopeUser, entry)
		}
	}
	if email != "" {
		if entry, ok := b.activeEntry(EntryTypeEmail, email, now); ok {
			return toMatch(ScopeUser, entry)
		}
		for _, domain := range domainSuffixes(email) {
			if entry, ok := b.activeEntry(EntryTypeEmailDomain, domain, now); ok {
				return toMatch(ScopeUser, entry)
			}
		}
	}
	for _, orgID := range subject.OrgIDs {
		if orgID == "" {
			continue
		}
		if entry, ok := b.activeEntry(EntryTypeOrgID, orgID, now); ok {
			return toMatch(ScopeOrganization, entry)
		}
	}
	return nil
}

// Expiry is checked here, not only on the License Server, so a block lifts on time between refreshes.
func (b *Blocklist) activeEntry(entryType EntryType, value string, now time.Time) (Entry, bool) {
	entry, ok := b.index[entryKey{entryType, strings.ToLower(value)}]
	if !ok {
		return Entry{}, false
	}
	if entry.ExpiresAt != nil && !entry.ExpiresAt.After(now) {
		return Entry{}, false
	}
	return entry, true
}

func toMatch(scope Scope, entry Entry) *Match {
	message := strings.TrimSpace(entry.Message)
	if message == "" {
		message = defaultOrgMessage
		if scope == ScopeUser {
			message = defaultUserMessage
		}
	}
	return &Match{Scope: scope, Message: message}
}

// domainSuffixes lists the email's domain and each parent domain, most specific first.
func domainSuffixes(email string) []string {
	at := strings.LastIndex(email, "@")
	if at == -1 {
		return nil
	}
	labels := strings.Split(email[at+1:], ".")
	suffixes := make([]string, 0, len(labels))
	for i := range labels {
		if suffix := strings.Join(labels[i:], "."); suffix != "" {
			suffixes = append(suffixes, suffix)
		}
	}
	return suffixes
}
