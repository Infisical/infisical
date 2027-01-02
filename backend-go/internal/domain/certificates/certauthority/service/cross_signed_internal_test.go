package service

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	certauthoritytest "github.com/infisical/api/internal/domain/certificates/certauthority/testing"
	"github.com/infisical/api/internal/platform/errutil"
)

func TestAssertCrossSignedAllowSubCa(t *testing.T) {
	ctx := t.Context()
	st := certauthoritytest.NewFakeStore()
	newCA := func(name string, parent *uuid.UUID) *models.CA {
		typ := models.InternalRoot
		if parent != nil {
			typ = models.InternalIntermediate
		}
		ca, err := models.NewInternal(models.NewInternalInput{ProjectID: "p", Name: name, Internal: models.Internal{
			Type: typ, ParentCaID: parent, CommonName: name, DN: "CN=" + name, KeyAlgorithm: "EC_prime256v1", CrlValidityDays: models.DefaultCrlValidityDays,
		}})
		if err != nil {
			t.Fatal(err)
		}
		saved, err := st.Create(ctx, ca)
		if err != nil {
			t.Fatal(err)
		}
		return saved
	}
	now := time.Now()
	root := newCA("root", nil)
	rootID := root.ID()
	mid := newCA("mid", &rootID)
	midID := mid.ID()
	attached := newCA("attached", nil)
	attachedID := attached.ID()
	attachedChildParent := attached.ID()
	newCA("attached-child", &attachedChildParent)
	stores := Stores{CAs: st}

	if err := assertCrossSignedAllowSubCa(ctx, stores, midID, nil, now); err != nil {
		t.Fatalf("no cross-signed certificate: %v", err)
	}
	limit := 2
	if _, err := st.SaveCrossSigned(ctx, &models.CrossSignedCert{CaID: rootID, Issuer: "CN=old", SerialNumber: "01", PublicKeyFingerprint: "fp", NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour), MaxPathLength: &limit}); err != nil {
		t.Fatal(err)
	}
	if err := assertCrossSignedAllowSubCa(ctx, stores, midID, nil, now); err != nil {
		t.Fatalf("within the limit: %v", err)
	}
	var e *errutil.Error
	err := assertCrossSignedAllowSubCa(ctx, stores, midID, &attachedID, now)
	if !errors.As(err, &e) || e.Status != 400 || e.Message != "The cross-signed certificate of CA 'root' doesn't allow another CA level below it, so this CA can't be added under it. Replace that cross-signed certificate with one that allows more levels, or remove it first." {
		t.Fatalf("attached CA with its own sub-CA: %v", err)
	}
	if err := assertCrossSignedAllowSubCa(ctx, stores, midID, nil, now.Add(2*time.Hour)); err != nil {
		t.Fatalf("expired cross-signed certificate still limits: %v", err)
	}
}
