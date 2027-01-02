package orgssosettingstest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RunStoreContract is the behaviour every store.Store must have. newOrg returns the ID of an
// organization with default settings.
func RunStoreContract(t *testing.T, s store.Store, newOrg func(t *testing.T) uuid.UUID) {
	t.Helper()
	ctx := t.Context()
	mustFind := func(t *testing.T, orgID uuid.UUID) *models.Settings {
		t.Helper()
		found, err := s.FindByOrgID(ctx, orgID, pgtx.Primary)
		if err != nil || found == nil {
			t.Fatalf("FindByOrgID: %+v %v", found, err)
		}
		return found
	}

	t.Run("a new org has everything off", func(t *testing.T) {
		orgID := newOrg(t)
		rec := mustFind(t, orgID).Record()
		want := models.Record{OrgID: orgID, SsoMfaTrust: models.MFATrustNone}
		if rec != want {
			t.Fatalf("got %+v, want %+v", rec, want)
		}
		locked, err := s.FindByOrgIDForUpdate(ctx, orgID)
		if err != nil || locked == nil || locked.Record() != want {
			t.Fatalf("FindByOrgIDForUpdate: %+v %v", locked, err)
		}
	})

	t.Run("a missing org is nil without error", func(t *testing.T) {
		missing := models.Restore(models.Record{OrgID: uuid.New(), SsoMfaTrust: models.MFATrustNone})
		if got, err := s.FindByOrgID(ctx, missing.OrgID(), pgtx.Primary); got != nil || err != nil {
			t.Fatalf("FindByOrgID: %+v %v", got, err)
		}
		if got, err := s.FindByOrgIDForUpdate(ctx, missing.OrgID()); got != nil || err != nil {
			t.Fatalf("FindByOrgIDForUpdate: %+v %v", got, err)
		}
		if got, err := s.SaveSignInSettings(ctx, missing); got != nil || err != nil {
			t.Fatalf("SaveSignInSettings: %+v %v", got, err)
		}
		if err := s.SaveEnforcementDisabled(ctx, missing); err != nil {
			t.Fatal(err)
		}
		if err := s.SaveGoogleSsoLastUsed(ctx, missing); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("each save writes only its own columns", func(t *testing.T) {
		orgID, other := newOrg(t), newOrg(t)

		settings := mustFind(t, orgID)
		settings.RecordGoogleSsoUse(time.Now().UTC().Truncate(time.Second))
		if err := s.SaveGoogleSsoLastUsed(ctx, settings); err != nil {
			t.Fatal(err)
		}

		// A stale copy that never saw the Google sign-in must not erase it.
		stale := models.Restore(models.Record{OrgID: orgID, SsoMfaTrust: models.MFATrustNone})
		on, trust := true, models.MFATrustAlways
		if err := stale.ChangeSignInSettings(models.SignInChange{BypassOrgAuthEnabled: &on, SsoMfaTrust: &trust, TrustSsoEmails: &on}, nil); err != nil {
			t.Fatal(err)
		}
		saved, err := s.SaveSignInSettings(ctx, stale)
		if err != nil || saved == nil {
			t.Fatalf("SaveSignInSettings: %+v %v", saved, err)
		}
		rec := saved.Record()
		if !rec.BypassOrgAuthEnabled || rec.SsoMfaTrust != models.MFATrustAlways || !rec.TrustSsoEmails || rec.GoogleSsoAuthLastUsed == nil {
			t.Fatalf("unexpected saved settings: %+v", rec)
		}

		disabled := mustFind(t, orgID)
		disabled.DisableEnforcement()
		if err := s.SaveEnforcementDisabled(ctx, disabled); err != nil {
			t.Fatal(err)
		}
		rec = mustFind(t, orgID).Record()
		if rec.AuthEnforced || rec.ScimEnabled || !rec.BypassOrgAuthEnabled || rec.GoogleSsoAuthLastUsed == nil {
			t.Fatalf("unexpected settings after disabling enforcement: %+v", rec)
		}
		if got := mustFind(t, other).Record(); got != (models.Record{OrgID: other, SsoMfaTrust: models.MFATrustNone}) {
			t.Fatalf("another org changed: %+v", got)
		}
	})
}
