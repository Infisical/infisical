package models

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func ptr[T any](v T) *T { return &v }

func TestChangeSignInSettings(t *testing.T) {
	used := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	fresh := func(change func(*Record)) *Settings {
		rec := Record{OrgID: uuid.New(), SsoMfaTrust: MFATrustNone}
		if change != nil {
			change(&rec)
		}
		return Restore(rec)
	}

	t.Run("enforces SSO once the active LDAP config has been signed in through", func(t *testing.T) {
		s := fresh(nil)
		if err := s.ChangeSignInSettings(SignInChange{AuthEnforced: ptr(true)}, []ActiveMethod{{Method: ProviderLDAP, LastUsed: &used}}); err != nil || !s.IsSsoEnforced() {
			t.Fatalf("err=%v enforced=%v", err, s.IsSsoEnforced())
		}
	})

	t.Run("refuses SSO and Google SSO enforcement together, even when one is already on", func(t *testing.T) {
		s := fresh(func(r *Record) { r.GoogleSsoAuthEnforced = true })
		before := s.Record()
		err := s.ChangeSignInSettings(SignInChange{AuthEnforced: ptr(true)}, []ActiveMethod{{Method: ProviderSAML, LastUsed: &used}})
		if err == nil || err.Error() == "" || s.Record() != before {
			t.Fatalf("err=%v rec=%+v", err, s.Record())
		}
	})

	t.Run("lets a change that enforces neither through while both are already on", func(t *testing.T) {
		s := fresh(func(r *Record) { r.AuthEnforced, r.GoogleSsoAuthEnforced = true, true })
		if err := s.ChangeSignInSettings(SignInChange{BypassOrgAuthEnabled: ptr(true)}, nil); err != nil || !s.AllowsAdminBypass() {
			t.Fatalf("err=%v", err)
		}
	})

	t.Run("refuses Google SSO enforcement before anyone signed in with Google, and allows it after", func(t *testing.T) {
		s := fresh(nil)
		if err := s.ChangeSignInSettings(SignInChange{GoogleSsoAuthEnforced: ptr(true)}, nil); err == nil || s.IsGoogleSsoEnforced() {
			t.Fatalf("err=%v", err)
		}
		s.RecordGoogleSsoUse(used)
		if err := s.ChangeSignInSettings(SignInChange{GoogleSsoAuthEnforced: ptr(true)}, nil); err != nil || !s.IsGoogleSsoEnforced() {
			t.Fatalf("err=%v", err)
		}
	})

	t.Run("turns trusting the IdP's emails on and off without touching the other settings", func(t *testing.T) {
		s := fresh(func(r *Record) { r.AuthEnforced, r.SsoMfaTrust = true, MFATrustSignal })
		if err := s.ChangeSignInSettings(SignInChange{TrustSsoEmails: ptr(true)}, nil); err != nil || !s.TrustsSsoEmails(true) || s.TrustsSsoEmails(false) {
			t.Fatalf("err=%v", err)
		}
		if err := s.ChangeSignInSettings(SignInChange{TrustSsoEmails: ptr(false)}, nil); err != nil || s.TrustsSsoEmails(true) {
			t.Fatalf("err=%v", err)
		}
		if !s.IsSsoEnforced() || s.MFATrust() != MFATrustSignal {
			t.Fatalf("other settings changed: %+v", s.Record())
		}
	})
}

func TestChangeScimAndDisableEnforcement(t *testing.T) {
	s := Restore(Record{OrgID: uuid.New(), AuthEnforced: true})
	if err := s.ChangeScim(true, []ActiveMethod{{Method: ProviderLDAP}}); err == nil || s.IsScimEnabled() {
		t.Fatalf("SCIM enabled with only LDAP: %v", err)
	}
	if err := s.ChangeScim(true, []ActiveMethod{{Method: ProviderOIDC}}); err != nil || !s.IsScimEnabled() {
		t.Fatalf("err=%v", err)
	}
	if !s.DisableEnforcement() || s.IsSsoEnforced() || s.IsScimEnabled() {
		t.Fatalf("enforcement still on: %+v", s.Record())
	}
	if s.DisableEnforcement() {
		t.Fatal("reported enforcement as on twice")
	}
	if err := s.ChangeScim(false, nil); err != nil {
		t.Fatal(err)
	}
}

func TestAssertCanActivateConfig(t *testing.T) {
	if err := Restore(Record{}).AssertCanActivateConfig(ProviderSAML); err != nil {
		t.Fatal(err)
	}
	err := Restore(Record{GoogleSsoAuthEnforced: true}).AssertCanActivateConfig(ProviderOIDC)
	want := "You cannot enable OIDC SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable OIDC SSO."
	if err == nil || err.Error() != want {
		t.Fatalf("got %v", err)
	}
}
