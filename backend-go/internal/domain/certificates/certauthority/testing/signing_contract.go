package certauthoritytest

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func runSigningContract(t *testing.T, s store.Store, newFixture func(t *testing.T) Fixture) {
	ctx := context.Background()

	newIntermediate := func(t *testing.T) (*models.CA, Fixture) {
		t.Helper()
		fx := newFixture(t)
		root, err := s.Create(ctx, NewInternalCA(t, fx.ProjectID, "signing-root"))
		if err != nil {
			t.Fatal(err)
		}
		ca, err := s.Create(ctx, newChildCA(t, fx.ProjectID, "signing-child", root.ID()))
		if err != nil {
			t.Fatal(err)
		}
		return ca, fx
	}

	t.Run("signing config is one per CA and keeps provider fields", func(t *testing.T) {
		ca, fx := newIntermediate(t)
		internalID := ca.Internal().ID
		if got, err := s.FindSigningConfig(ctx, pgtx.Primary, internalID); err != nil || got != nil {
			t.Fatalf("FindSigningConfig before create = %v, %v", got, err)
		}
		manual, err := models.NewSigningConfig(models.NewSigningConfigInput{InternalCaID: internalID, Type: models.SigningManual})
		if err != nil {
			t.Fatal(err)
		}
		created, err := s.CreateSigningConfig(ctx, manual)
		if err != nil || created.ID() == uuid.Nil || created.Type() != models.SigningManual {
			t.Fatalf("CreateSigningConfig = %v, %v", created, err)
		}
		if _, err := s.CreateSigningConfig(ctx, manual); !errors.Is(err, store.ErrSigningConfigExists) {
			t.Fatalf("second CreateSigningConfig err = %v, want ErrSigningConfigExists", err)
		}
		if err := s.DeleteSigningConfig(ctx, created.ID()); err != nil {
			t.Fatal(err)
		}

		connectionID := fx.AppConnectionID
		template, caName := "SubCA", "corp-ca"
		adcs, err := models.NewSigningConfig(models.NewSigningConfigInput{
			InternalCaID: internalID, Type: models.SigningADCS, AppConnectionID: &connectionID,
			Destination: &models.Destination{Template: &template, CaName: &caName},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.CreateSigningConfig(ctx, adcs); err != nil {
			t.Fatal(err)
		}
		found, err := s.FindSigningConfig(ctx, pgtx.Primary, internalID)
		if err != nil || found == nil {
			t.Fatalf("FindSigningConfig = %v, %v", found, err)
		}
		d := found.Destination()
		if found.Type() != models.SigningADCS || *found.AppConnectionID() != connectionID || d == nil || *d.Template != "SubCA" || *d.CaName != "corp-ca" || d.ApplicationID != nil {
			t.Fatalf("stored config = %+v, destination %+v", found.Record(), d)
		}

		newTemplate := "Other"
		if _, err := found.Reconfigure(models.SigningChange{Destination: &models.Destination{Template: &newTemplate}}); err != nil {
			t.Fatal(err)
		}
		saved, err := s.SaveSigningConfig(ctx, found)
		if err != nil || *saved.Destination().Template != "Other" || saved.Destination().CaName != nil {
			t.Fatalf("SaveSigningConfig = %+v, %v", saved, err)
		}
	})

	t.Run("auto-renewal is stored on the internal CA", func(t *testing.T) {
		ca, _ := newIntermediate(t)
		internalID := ca.Internal().ID
		if got, err := s.FindAutoRenewal(ctx, pgtx.Primary, uuid.New()); err != nil || got != nil {
			t.Fatalf("FindAutoRenewal of missing CA = %v, %v", got, err)
		}
		initial, err := s.FindAutoRenewal(ctx, pgtx.Primary, internalID)
		if err != nil || initial == nil || initial.Enabled() || initial.DaysBeforeExpiry() != nil || initial.LastStatus() != nil {
			t.Fatalf("initial auto-renewal = %+v, %v", initial, err)
		}
		status, message := "failed", "boom"
		seeded := models.RestoreAutoRenewal(models.AutoRenewalRecord{Enabled: true, DaysBeforeExpiry: ptr(5), LastStatus: &status, LastMessage: &message})
		saved, err := s.SaveAutoRenewal(ctx, internalID, seeded)
		if err != nil || !saved.Enabled() || *saved.DaysBeforeExpiry() != 5 || *saved.LastStatus() != "failed" || *saved.LastMessage() != "boom" {
			t.Fatalf("SaveAutoRenewal = %+v, %v", saved, err)
		}
		reread, err := s.FindAutoRenewal(ctx, pgtx.Primary, internalID)
		if err != nil || !reread.Enabled() || *reread.DaysBeforeExpiry() != 5 {
			t.Fatalf("FindAutoRenewal after save = %+v, %v", reread, err)
		}
	})
}

func ptr[T any](v T) *T { return &v }
