package models

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func ptr[T any](v T) *T { return &v }

func used(t *testing.T, settings Settings) *Config {
	t.Helper()
	c, err := New(uuid.New(), settings, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	c.RecordUse(time.Now())
	return c
}

const mtlsMessage = "clientCertificate and clientKeyCertificate must be provided together for mTLS."

func TestNewRefusesAnUnpairedClientCertificate(t *testing.T) {
	if _, err := New(uuid.New(), Settings{EncryptedLdapClientCertificate: []byte("cert")}, time.Now()); err == nil || err.Error() != mtlsMessage {
		t.Fatalf("got %v", err)
	}
	if _, err := New(uuid.New(), Settings{EncryptedLdapClientKeyCertificate: []byte("key")}, time.Now()); err == nil {
		t.Fatal("a key without its certificate was accepted")
	}
}

func TestReconfigure(t *testing.T) {
	base := Settings{IsActive: true, URL: "ldaps://ldap.example.com", SearchBase: "dc=example,dc=com", SearchFilter: "(uid={{username}})"}

	t.Run("group search fields and unchanged values keep the last use", func(t *testing.T) {
		c := used(t, base)
		change, err := c.Reconfigure(Patch{GroupSearchBase: ptr("ou=groups"), GroupSearchFilter: ptr("(member={{.UserDN}})"), URL: ptr(base.URL), IsActive: ptr(true)}, false)
		if err != nil || change.ConnectionChanged || !c.HasBeenUsed() || c.IsLastUsedReset() || c.AssertGroupSearchConfigured() != nil {
			t.Fatalf("got %+v, %v", change, err)
		}
	})

	changed := map[string]Patch{
		"the URL":                   {URL: ptr("ldaps://other.example.com")},
		"the search base":           {SearchBase: ptr("dc=other")},
		"the search filter":         {SearchFilter: ptr("(cn={{username}})")},
		"the unique user attribute": {UniqueUserAttribute: ptr("entryUUID")},
		"turning it off":            {IsActive: ptr(false)},
	}
	for name, patch := range changed {
		t.Run(name+" clears the last use and turns enforcement off", func(t *testing.T) {
			c := used(t, base)
			change, err := c.Reconfigure(patch, false)
			if err != nil || !change.EnforcementMustBeDisabled || c.HasBeenUsed() || !c.IsLastUsedReset() {
				t.Fatalf("got %+v, %v", change, err)
			}
		})
	}

	t.Run("changed credentials of an inactive config change the connection only", func(t *testing.T) {
		inactive := base
		inactive.IsActive = false
		c := used(t, inactive)
		change, err := c.Reconfigure(Patch{EncryptedLdapBindPass: []byte("new")}, true)
		if err != nil || !change.ConnectionChanged || change.EnforcementMustBeDisabled || string(c.Record().EncryptedLdapBindPass) != "new" {
			t.Fatalf("got %+v, %v", change, err)
		}
	})

	t.Run("a client certificate without its key is refused and nothing changes", func(t *testing.T) {
		c := used(t, base)
		_, err := c.Reconfigure(Patch{URL: ptr("ldaps://other.example.com"), EncryptedLdapClientCertificate: Certificate{Set: true, Value: []byte("cert")}}, true)
		if err == nil || err.Error() != mtlsMessage {
			t.Fatalf("got %v", err)
		}
		if rec := c.Record(); rec.URL != base.URL || rec.EncryptedLdapClientCertificate != nil || !c.HasBeenUsed() || c.IsLastUsedReset() {
			t.Fatalf("a refused change altered the config: %+v", rec)
		}
	})

	t.Run("removing the key alone is refused, removing both is not", func(t *testing.T) {
		paired := base
		paired.EncryptedLdapClientCertificate, paired.EncryptedLdapClientKeyCertificate = []byte("cert"), []byte("key")
		c := used(t, paired)
		if _, err := c.Reconfigure(Patch{EncryptedLdapClientKeyCertificate: Certificate{Set: true}}, true); err == nil {
			t.Fatal("removing only the key was accepted")
		}
		if _, err := c.Reconfigure(Patch{EncryptedLdapClientKeyCertificate: Certificate{Set: true}, EncryptedLdapClientCertificate: Certificate{Set: true}}, true); err != nil {
			t.Fatal(err)
		}
		if rec := c.Record(); rec.EncryptedLdapClientCertificate != nil || rec.EncryptedLdapClientKeyCertificate != nil {
			t.Fatalf("got %+v", rec)
		}
	})

	t.Run("group maps need a group search base", func(t *testing.T) {
		err := used(t, base).AssertGroupSearchConfigured()
		if err == nil || err.Error() != "Configure a group search base in your LDAP configuration in order to proceed." {
			t.Fatalf("got %v", err)
		}
	})
}
