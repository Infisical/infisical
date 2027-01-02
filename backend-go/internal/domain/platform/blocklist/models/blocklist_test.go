package models_test

import (
	"regexp"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/blocklist/models"
)

const (
	rootOrgID = "6f1c6c2e-8d0a-4a7e-9a55-1d2f3b4c5d6e"
	subOrgID  = "0b6a7f2c-3e4d-4b5a-8c9d-0e1f2a3b4c5d"
	userID    = "9e8d7c6b-5a49-4382-a716-151413121110"
)

var now = time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)

func entry(entryType models.EntryType, value string) models.Entry {
	return models.Entry{ID: string(entryType) + ":" + value, Type: entryType, Value: value}
}

func TestFindBlock_BlocksTheUser(t *testing.T) {
	cases := []struct {
		name  string
		entry models.Entry
		email string
	}{
		{"a blocked user id", entry(models.EntryTypeUserID, userID), "ada@acme.test"},
		{"a blocked email", entry(models.EntryTypeEmail, "ada@acme.test"), "ada@acme.test"},
		{"an email in another case", entry(models.EntryTypeEmail, "ada@acme.test"), "Ada@ACME.test"},
		{"a blocked domain", entry(models.EntryTypeEmailDomain, "acme.test"), "ada@acme.test"},
		{"a subdomain of a blocked domain", entry(models.EntryTypeEmailDomain, "acme.test"), "ada@eu.mail.acme.test"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			match := models.Restore([]models.Entry{tc.entry}).FindBlock(models.Subject{UserID: userID, Email: tc.email}, now)
			if match == nil || match.Scope != models.ScopeUser {
				t.Fatalf("want a user block, got %+v", match)
			}
		})
	}
}

func TestFindBlock_DoesNotBlockLookalikes(t *testing.T) {
	blocklist := models.Restore([]models.Entry{
		entry(models.EntryTypeEmailDomain, "acme.test"), entry(models.EntryTypeEmail, "ada@other.test"),
	})
	for _, email := range []string{"ada@notacme.test", "ada@acme.test.evil", "bob@other.test"} {
		if match := blocklist.FindBlock(models.Subject{OrgIDs: []string{rootOrgID}, UserID: userID, Email: email}, now); match != nil {
			t.Fatalf("%s: want no block, got %+v", email, match)
		}
	}
}

func TestFindBlock_RootOrgBlockCoversSubOrgsOnly(t *testing.T) {
	rootBlocked := models.Restore([]models.Entry{entry(models.EntryTypeOrgID, rootOrgID)})
	subBlocked := models.Restore([]models.Entry{entry(models.EntryTypeOrgID, subOrgID)})

	if match := rootBlocked.FindBlock(models.Subject{OrgIDs: []string{subOrgID, rootOrgID}}, now); match == nil || match.Scope != models.ScopeOrganization {
		t.Fatalf("sub-org of a blocked root: got %+v", match)
	}
	if match := subBlocked.FindBlock(models.Subject{OrgIDs: []string{rootOrgID, rootOrgID}}, now); match != nil {
		t.Fatalf("root of a blocked sub-org: got %+v", match)
	}
}

func TestFindBlock_UserBlockWinsOverOrgBlock(t *testing.T) {
	orgEntry, userEntry := entry(models.EntryTypeOrgID, rootOrgID), entry(models.EntryTypeUserID, userID)
	orgEntry.Message, userEntry.Message = "org reason", "user reason"

	match := models.Restore([]models.Entry{orgEntry, userEntry}).FindBlock(models.Subject{OrgIDs: []string{rootOrgID}, UserID: userID}, now)

	if match == nil || *match != (models.Match{Scope: models.ScopeUser, Message: "user reason"}) {
		t.Fatalf("got %+v", match)
	}
}

func TestFindBlock_IgnoresExpiredEntry(t *testing.T) {
	expired := entry(models.EntryTypeOrgID, rootOrgID)
	expiresAt := now.Add(-time.Second)
	expired.ExpiresAt = &expiresAt

	if match := models.Restore([]models.Entry{expired}).FindBlock(models.Subject{OrgIDs: []string{rootOrgID}}, now); match != nil {
		t.Fatalf("got %+v", match)
	}
}

func TestFindBlock_Message(t *testing.T) {
	cases := []struct {
		scope   models.Scope
		message string
		want    string
	}{
		{models.ScopeUser, "", `restricted for this account`},
		{models.ScopeUser, "  ", `restricted for this account`},
		{models.ScopeOrganization, "", `restricted\. Contact support`},
		{models.ScopeOrganization, "Unpaid invoices", `^Unpaid invoices$`},
	}
	for _, tc := range cases {
		blocked := entry(models.EntryTypeOrgID, rootOrgID)
		if tc.scope == models.ScopeUser {
			blocked = entry(models.EntryTypeUserID, userID)
		}
		blocked.Message = tc.message
		match := models.Restore([]models.Entry{blocked}).FindBlock(models.Subject{OrgIDs: []string{rootOrgID}, UserID: userID}, now)
		if match == nil || !regexp.MustCompile(tc.want).MatchString(match.Message) {
			t.Fatalf("%s %q: got %+v", tc.scope, tc.message, match)
		}
	}
}
