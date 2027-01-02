package service

import (
	"context"
	"crypto/x509"
	"errors"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/x509util"
)

// RebuiltCrl is a freshly signed CRL and its PEM.
type RebuiltCrl struct {
	Crl *models.Crl
	PEM string
}

// rebuildCrl re-signs the CA's CRL from its revoked certificates. Reads go to the primary so a
// revocation just written is on the list; the compare-and-swap on the CRL number refuses a write
// that raced another pod.
func (s *Service) rebuildCrl(ctx context.Context, ca *models.CA) (*RebuiltCrl, error) {
	unlock, ok, err := s.deps.CrlLock.TryLock(ctx, ca.ID())
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errutil.BadRequest("Another CRL update for this CA is still in progress. Try again shortly.")
	}
	defer unlock()

	current, err := s.deps.Store.FindCrl(ctx, pgtx.Primary, ca.ID())
	if err != nil {
		return nil, err
	}
	if current == nil {
		return nil, errutil.NotFound("CRL for CA with ID '%s' not found", ca.ID())
	}
	signer, _, err := s.caSigner(ctx, pgtx.Primary, ca)
	if err != nil {
		return nil, err
	}
	issuer, err := s.activeCertificate(ctx, pgtx.Primary, ca)
	if err != nil {
		return nil, err
	}
	revoked, err := s.deps.Revocations.RevokedBy(ctx, pgtx.Primary, ca.ID())
	if err != nil {
		return nil, err
	}
	internal := ca.Internal()
	now := s.deps.Now()
	nextUpdate, err := crlNextUpdate(now, internal.CrlValidityDays, internal.NotAfter)
	if err != nil {
		return nil, err
	}
	dn, err := x509util.ParseName(internal.DN)
	if err != nil {
		return nil, err
	}
	dnDER, err := dn.DER()
	if err != nil {
		return nil, err
	}
	number := nextCrlNumber(current.CrlNumber, now)
	der, err := buildCrl(crlInput{
		Signer: signer, KeyAlgorithm: x509util.KeyAlgorithm(internal.KeyAlgorithm), Issuer: issuer, IssuerDN: dnDER,
		Number: number, ThisUpdate: now, NextUpdate: nextUpdate, Revoked: revoked,
	})
	if err != nil {
		return nil, err
	}
	encrypted, err := s.deps.Keys.Encrypt(ctx, ca.ProjectID(), der)
	if err != nil {
		return nil, err
	}
	next := *current
	next.EncryptedCrl, next.ThisUpdate, next.NextUpdate, next.CrlNumber = encrypted, &now, &nextUpdate, number
	replaced, err := s.deps.Store.ReplaceCrl(ctx, &next, current.CrlNumber)
	if err != nil {
		return nil, err
	}
	if !replaced {
		return nil, errutil.Conflict("Another request updated the CRL of CA '%s' at the same time. Try again shortly.", ca.Name())
	}
	return &RebuiltCrl{Crl: &next, PEM: x509util.CRLPEM(der)}, nil
}

// rebuildCrlAfterChange rebuilds the CRL after a change that already committed, turning a failure into
// the warning the response carries; the scheduled job retries later.
func (s *Service) rebuildCrlAfterChange(ctx context.Context, ca *models.CA, trigger models.CrlTrigger) string {
	rebuilt, err := s.rebuildCrl(ctx, ca)
	if err == nil {
		s.crlRegenerated(ctx, ca, rebuilt, trigger)
		return ""
	}
	s.logger.WarnContext(ctx, "CRL rebuild after CA change failed", "caId", ca.ID(), "trigger", trigger, "err", err)
	var e *errutil.Error
	switch {
	case errors.As(err, &e) && e.Message == "Another CRL update for this CA is still in progress. Try again shortly.":
		return "Another CRL update for this CA is in progress. The CRL will be regenerated automatically."
	case errors.As(err, &e) && e.Status < 500:
		return e.Message
	default:
		return "Failed to sign the CRL. It will be regenerated automatically once the CA key is reachable."
	}
}

// activeCertificate parses the CA's active certificate, nil when it has none yet.
func (s *Service) activeCertificate(ctx context.Context, from pgtx.ReadFrom, ca *models.CA) (*x509.Certificate, error) {
	internal := ca.Internal()
	if internal == nil || internal.ActiveCaCertID == nil {
		return nil, nil //nolint:nilnil // a CA without a certificate is a normal state
	}
	row, err := s.deps.Store.FindCert(ctx, from, *internal.ActiveCaCertID)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, errutil.NotFound("CA certificate not found")
	}
	der, err := s.deps.Keys.Decrypt(ctx, ca.ProjectID(), row.EncryptedCertificate)
	if err != nil {
		return nil, err
	}
	return x509.ParseCertificate(der)
}

func (s *Service) crlRegenerated(ctx context.Context, ca *models.CA, rebuilt *RebuiltCrl, trigger models.CrlTrigger) {
	if s.deps.CrlEvents == nil {
		return
	}
	s.deps.CrlEvents.CrlRegenerated(ctx, nil, ca, rebuilt.Crl, trigger)
}
