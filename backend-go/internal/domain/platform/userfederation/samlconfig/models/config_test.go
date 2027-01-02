package models

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

func message(err error) string {
	var appErr *errutil.Error
	if errors.As(err, &appErr) {
		return appErr.Message
	}
	return ""
}

func active(t *testing.T, provider Provider) *Config {
	t.Helper()
	c, err := New(uuid.New(), Settings{AuthProvider: provider, IsActive: true}, true, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	c.RecordUse(time.Now())
	return c
}

func ptr[T any](v T) *T { return &v }

func TestNew(t *testing.T) {
	if _, err := New(uuid.New(), Settings{AuthProvider: ProviderOkta, IsActive: true}, false, time.Now()); message(err) != certificateRequired {
		t.Fatalf("got %v", err)
	}
	if _, err := New(uuid.New(), Settings{AuthProvider: ProviderOkta}, false, time.Now()); err != nil {
		t.Fatalf("an inactive draft needs no certificate: %v", err)
	}
	if _, err := New(uuid.New(), Settings{AuthProvider: ProviderOkta, EnableGroupSync: true}, true, time.Now()); message(err) != groupSyncUnsupported {
		t.Fatalf("got %v", err)
	}
	if c, err := New(uuid.New(), Settings{AuthProvider: ProviderGoogle, EnableGroupSync: true}, true, time.Now()); err != nil || !c.SyncsGroups() {
		t.Fatalf("got %v, %v", c, err)
	}
}

func TestReconfigure(t *testing.T) {
	t.Run("MFA fields alone keep the last use and enforcement", func(t *testing.T) {
		c := active(t, ProviderOkta)
		change, err := c.Reconfigure(Patch{MfaSignalAttribute: NullableString{Set: true, Value: ptr("mfa")}}, false, true)
		if err != nil || change.ConnectionChanged || change.EnforcementMustBeDisabled || !c.HasBeenUsed() || c.IsLastUsedReset() {
			t.Fatalf("got %+v, %v", change, err)
		}
		if *c.Record().MfaSignalAttribute != "mfa" {
			t.Fatal("not applied")
		}
	})

	t.Run("a changed secret on an active config clears the last use and turns enforcement off", func(t *testing.T) {
		c := active(t, ProviderOkta)
		change, err := c.Reconfigure(Patch{EncryptedSamlIssuer: []byte("new")}, true, true)
		if err != nil || !change.EnforcementMustBeDisabled || c.HasBeenUsed() || !c.IsLastUsedReset() {
			t.Fatalf("got %+v, %v", change, err)
		}
	})

	t.Run("activating an inactive config changes the connection but enforcement was not on it", func(t *testing.T) {
		c, _ := New(uuid.New(), Settings{AuthProvider: ProviderOkta}, true, time.Now())
		change, err := c.Reconfigure(Patch{IsActive: ptr(true)}, false, true)
		if err != nil || !change.ConnectionChanged || change.EnforcementMustBeDisabled || !c.IsActive() {
			t.Fatalf("got %+v, %v", change, err)
		}
	})

	t.Run("moving off a group-claim provider turns group sync off", func(t *testing.T) {
		c, _ := New(uuid.New(), Settings{AuthProvider: ProviderGoogle, EnableGroupSync: true}, true, time.Now())
		if _, err := c.Reconfigure(Patch{AuthProvider: ptr(ProviderOkta)}, false, true); err != nil || c.SyncsGroups() {
			t.Fatalf("syncs = %v, %v", c.SyncsGroups(), err)
		}
	})

	t.Run("refusals leave the config as it was", func(t *testing.T) {
		c := active(t, ProviderOkta)
		if _, err := c.Reconfigure(Patch{EnableGroupSync: ptr(true)}, false, true); message(err) != groupSyncUnsupported {
			t.Fatalf("got %v", err)
		}
		if _, err := c.Reconfigure(Patch{AuthProvider: ptr(ProviderAzure)}, true, false); message(err) != certificateRequired {
			t.Fatalf("got %v", err)
		}
		if rec := c.Record(); rec.AuthProvider != ProviderOkta || !c.HasBeenUsed() || c.IsLastUsedReset() || rec.EnableGroupSync {
			t.Fatalf("changed: %+v", rec)
		}
	})
}
