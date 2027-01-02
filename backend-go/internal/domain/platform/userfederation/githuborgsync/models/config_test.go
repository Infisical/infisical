package models

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestReconfigure(t *testing.T) {
	build := func() *Config { return New(uuid.New(), "acme", false, []byte("old"), time.Now()) }
	on := true

	t.Run("an empty name and token keep the current ones and need no access check", func(t *testing.T) {
		c := build()
		if c.Reconfigure(Patch{IsActive: &on}) {
			t.Fatal("asked for an access check")
		}
		if c.GithubOrgName() != "acme" || string(c.EncryptedAccessToken()) != "old" || !c.IsSyncEnabled() {
			t.Fatalf("got %+v", c.Record())
		}
	})

	t.Run("a new organization or token must be checked, and leaves the state alone", func(t *testing.T) {
		c := build()
		if !c.Reconfigure(Patch{GithubOrgName: "globex"}) || c.GithubOrgName() != "globex" || c.IsSyncEnabled() {
			t.Fatalf("got %+v", c.Record())
		}
		c = build()
		if !c.Reconfigure(Patch{EncryptedAccessToken: []byte("new")}) || string(c.EncryptedAccessToken()) != "new" {
			t.Fatalf("got %+v", c.Record())
		}
	})

	t.Run("a stored row without a state reads as not syncing", func(t *testing.T) {
		if Restore(Record{}).IsSyncEnabled() {
			t.Fatal("enabled")
		}
	})
}
