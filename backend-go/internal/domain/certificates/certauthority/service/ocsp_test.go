package service_test

import (
	"context"
	"crypto"
	"crypto/x509"
	"math/big"
	"testing"
	"time"

	"github.com/google/uuid"
	"golang.org/x/crypto/ocsp"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeOcspCerts map[string]service.OcspCertificate

func (f fakeOcspCerts) BySerialNumbers(_ context.Context, _ uuid.UUID, serials []string) ([]service.OcspCertificate, error) {
	var out []service.OcspCertificate
	for _, s := range serials {
		if c, ok := f[s]; ok {
			out = append(out, c)
		}
	}
	return out, nil
}

func TestOcsp_SignsGoodRevokedUnknownAndRefusesDisabled(t *testing.T) {
	_, st, deps := newService(t)
	revokedAt := now.Add(-time.Hour)
	reason := 1
	serialGood, serialRevoked := "0a"+"11", "7f22"
	certs := fakeOcspCerts{
		serialGood:    {SerialNumber: serialGood},
		serialRevoked: {SerialNumber: serialRevoked, Revoked: true, RevokedAt: &revokedAt, RevocationReason: &reason},
	}
	svc := service.New(t.Context(), nil, &service.Deps{
		Store: st, Tx: pgtx.NewInMemoryRunner(service.Stores{CAs: st}, st.Snapshot), Access: deps, Permission: projectPermission{deps},
		Projects: deps, Licenses: deps, Keys: deps, Profiles: deps, Templates: deps, Revocations: deps, CrlLock: deps, CrlEvents: deps,
		OcspCertificates: certs, Now: func() time.Time { return now },
	})
	deps.plan.features[licensemodels.FeaturePkiOcsp] = true
	in := rootInput("ocsp")
	enabled := true
	in.IsOcspEnabled = &enabled
	ca, err := svc.CreateInternal(t.Context(), actor, in)
	if err != nil {
		t.Fatal(err)
	}
	_, active, err := svc.ActiveCert(t.Context(), actor, ca.ID())
	if err != nil {
		t.Fatal(err)
	}
	ask := func(serialHex string) *ocsp.Response {
		t.Helper()
		serial, _ := new(big.Int).SetString(serialHex, 16)
		req, err := ocsp.CreateRequest(&x509.Certificate{SerialNumber: serial}, active.Parsed, &ocsp.RequestOptions{Hash: crypto.SHA256})
		if err != nil {
			t.Fatal(err)
		}
		res, err := svc.Ocsp(t.Context(), ca.ID(), req)
		if err != nil {
			t.Fatal(err)
		}
		parsed, err := ocsp.ParseResponseForCert(res.Response, &x509.Certificate{SerialNumber: serial}, active.Parsed)
		if err != nil {
			t.Fatalf("parse %x: %v", res.Response, err)
		}
		return parsed
	}
	if r := ask(serialGood); r.Status != ocsp.Good || !r.NextUpdate.Equal(now.Add(time.Hour)) {
		t.Fatalf("good: %+v", r)
	}
	if r := ask(serialRevoked); r.Status != ocsp.Revoked || !r.RevokedAt.Equal(revokedAt) || r.RevocationReason != 1 {
		t.Fatalf("revoked: %+v", r)
	}
	if r := ask("0999"); r.Status != ocsp.Unknown || !r.NextUpdate.Equal(now.Add(time.Minute)) {
		t.Fatalf("unknown: %+v", r)
	}
	if res, _ := svc.Ocsp(t.Context(), ca.ID(), []byte("junk")); string(res.Response) != string(service.BuildOcspErrorResponse(service.OcspMalformedRequest)) {
		t.Fatalf("junk: %x", res.Response)
	}
	if res, _ := svc.Ocsp(t.Context(), uuid.New(), []byte("junk")); len(res.Response) != 5 {
		t.Fatalf("unknown CA: %x", res.Response)
	}
	disabled := false
	if _, err := svc.Update(t.Context(), actor, models.TypeInternal, ca.ID(), service.UpdateInput{Revocation: models.RevocationSettings{IsOcspEnabled: &disabled}}); err != nil {
		t.Fatal(err)
	}
	serial, _ := new(big.Int).SetString(serialGood, 16)
	req, _ := ocsp.CreateRequest(&x509.Certificate{SerialNumber: serial}, active.Parsed, nil)
	if res, _ := svc.Ocsp(t.Context(), ca.ID(), req); string(res.Response) != string(service.BuildOcspErrorResponse(service.OcspUnauthorized)) {
		t.Fatalf("disabled CA must answer unauthorized: %x", res.Response)
	}
}
