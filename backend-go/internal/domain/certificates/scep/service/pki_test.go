package service_test

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"io"
	"log/slog"
	"math/big"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/scep/models"
	"github.com/infisical/api/internal/domain/certificates/scep/pkimessage"
	"github.com/infisical/api/internal/domain/certificates/scep/service"
	sceptest "github.com/infisical/api/internal/domain/certificates/scep/testing"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/crypto/password"
)

const aes256CBC = "2.16.840.1.101.3.4.1.42"

func rsaParty(t *testing.T, cn string) pkimessage.RA {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: cn},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	return pkimessage.RA{Certificate: cert, Key: key}
}

func csrWithChallenge(t *testing.T, key *rsa.PrivateKey, challenge string) []byte {
	t.Helper()
	tmpl := &x509.CertificateRequest{Subject: pkix.Name{CommonName: "device"}}
	der, err := x509.CreateCertificateRequest(rand.Reader, tmpl, key)
	if err != nil {
		t.Fatal(err)
	}
	if challenge == "" {
		return der
	}
	value, _ := asn1.MarshalWithParams(challenge, "printable")
	return addChallenge(t, der, key, value)
}

// addChallenge re-signs a CSR with a challengePassword attribute, which x509.CreateCertificateRequest cannot emit.
func addChallenge(t *testing.T, der []byte, key *rsa.PrivateKey, value []byte) []byte {
	t.Helper()
	csr, _ := x509.ParseCertificateRequest(der)
	var tbs struct {
		Version    int
		Subject    asn1.RawValue
		PublicKey  asn1.RawValue
		Attributes asn1.RawValue `asn1:"optional,tag:0"`
	}
	if _, err := asn1.Unmarshal(csr.RawTBSCertificateRequest, &tbs); err != nil {
		t.Fatal(err)
	}
	attr, _ := asn1.Marshal(struct {
		Type   asn1.ObjectIdentifier
		Values asn1.RawValue
	}{asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 7}, asn1.RawValue{Tag: asn1.TagSet, IsCompound: true, Bytes: value}})
	attrs := asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 0, IsCompound: true, Bytes: attr}
	newTBS, _ := asn1.Marshal(struct {
		Version    int
		Subject    asn1.RawValue
		PublicKey  asn1.RawValue
		Attributes asn1.RawValue
	}{tbs.Version, tbs.Subject, tbs.PublicKey, attrs})
	digest := sha256.Sum256(newTBS)
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	out, _ := asn1.Marshal(struct {
		TBS       asn1.RawValue
		Algorithm pkix.AlgorithmIdentifier
		Signature asn1.BitString
	}{asn1.RawValue{FullBytes: newTBS}, pkix.AlgorithmIdentifier{Algorithm: asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 11}, Parameters: asn1.NullRawValue},
		asn1.BitString{Bytes: sig, BitLength: len(sig) * 8}})
	return out
}

type fakeRAKeys struct{ der []byte }

func (f fakeRAKeys) DecryptRAKey(context.Context, string, []byte) ([]byte, error) { return f.der, nil }

type fakeSigners struct{ issued bool }

func (f fakeSigners) IssuedByCA(context.Context, uuid.UUID, *x509.Certificate) (bool, error) {
	return f.issued, nil
}

type fakeRequests struct {
	requests map[uuid.UUID]*service.CertificateRequest
}

func (f fakeRequests) FindRequest(_ context.Context, _ string, id uuid.UUID) (*service.CertificateRequest, error) {
	return f.requests[id], nil
}

type fakeIssuer struct {
	cert   []byte
	issued []service.Issuance
}

func (f *fakeIssuer) Issue(_ context.Context, in service.Issuance) ([]byte, error) {
	f.issued = append(f.issued, in)
	return f.cert, nil
}

type fakeAudit struct{ failures []service.EnrollmentEvent }

func (f *fakeAudit) EnrollmentFailed(_ context.Context, e service.EnrollmentEvent) {
	f.failures = append(f.failures, e)
}

type pkiFixture struct {
	svc       *service.Service
	store     *sceptest.FakeStore
	scope     service.Scope
	config    models.Config
	profileID uuid.UUID
	ra        pkimessage.RA
	client    pkimessage.RA
	issuer    *fakeIssuer
	audit     *fakeAudit
	signers   *fakeSigners
	requests  fakeRequests
}

func newPKIFixture(t *testing.T, challengeType models.ChallengeType, allowRenewal bool) *pkiFixture {
	t.Helper()
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	f := &pkiFixture{store: sceptest.NewFakeStore(), profileID: uuid.New(), ra: rsaParty(t, "ra"), client: rsaParty(t, "client"),
		audit: &fakeAudit{}, signers: &fakeSigners{}, requests: fakeRequests{requests: map[uuid.UUID]*service.CertificateRequest{}}}
	f.issuer = &fakeIssuer{cert: f.client.Certificate.Raw}
	caID := uuid.New()
	hash, err := password.HashBcrypt("s3cret", 4)
	if err != nil {
		t.Fatal(err)
	}
	f.config = models.Config{ID: uuid.New(), AllowCertBasedRenewal: allowRenewal, ChallengeType: challengeType, HashedChallengePassword: &hash,
		RACertificate: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: f.ra.Certificate.Raw})), EncryptedRAKey: []byte("encrypted")}
	f.store.PutConfig(f.config)
	f.store.PutProfile(models.Profile{ID: f.profileID, ProjectID: "p", Slug: "devices", EnrollmentType: "scep", ConfigID: &f.config.ID, CaID: &caID})
	cas := fakeCAs{cas: map[uuid.UUID]*service.CA{caID: {ProjectID: "p", Internal: true}}}
	f.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: f.store, CAs: cas, Plans: &fakePlans{allowed: true},
		RAKeys: fakeRAKeys{der: x509.MarshalPKCS1PrivateKey(f.ra.Key)}, Signers: f.signers, Requests: f.requests, Issuer: f.issuer, Audit: f.audit,
	})
	f.scope = service.Scope{ProfileID: f.profileID}
	return f
}

func (f *pkiFixture) send(t *testing.T, messageType pkimessage.MessageType, csr []byte) (string, pkimessage.FailInfo, error) {
	t.Helper()
	msg, err := pkimessage.BuildRequest(f.client, f.ra.Certificate, messageType, "txn-1", []byte("0123456789abcdef"), csr, aes256CBC)
	if err != nil {
		t.Fatal(err)
	}
	reply, err := f.svc.PKIOperation(context.Background(), f.scope, msg, "10.0.0.1")
	if err != nil {
		return "", "", err
	}
	status, info, err := pkimessage.ReadCertRep(reply)
	if err != nil {
		t.Fatalf("ReadCertRep: %v", err)
	}
	return status, info, nil
}

func TestPKIOperationStaticChallenge(t *testing.T) {
	t.Run("a valid challenge issues the certificate", func(t *testing.T) {
		f := newPKIFixture(t, models.ChallengeStatic, false)
		status, _, err := f.send(t, pkimessage.MessagePKCSReq, csrWithChallenge(t, f.client.Key, "s3cret"))
		if err != nil || status != "0" || len(f.issuer.issued) != 1 || f.issuer.issued[0].Renewal || len(f.audit.failures) != 0 {
			t.Fatalf("status=%q err=%v issued=%d audits=%d", status, err, len(f.issuer.issued), len(f.audit.failures))
		}
	})
	t.Run("a wrong challenge fails with badRequest, audits and issues nothing", func(t *testing.T) {
		f := newPKIFixture(t, models.ChallengeStatic, true)
		status, info, err := f.send(t, pkimessage.MessagePKCSReq, csrWithChallenge(t, f.client.Key, "wrong"))
		if err != nil || status != "2" || info != pkimessage.FailBadRequest || len(f.issuer.issued) != 0 {
			t.Fatalf("status=%q info=%q err=%v issued=%d", status, info, err, len(f.issuer.issued))
		}
		if len(f.audit.failures) != 1 || f.audit.failures[0].FailReason != "Invalid challenge password" || f.audit.failures[0].ProfileSlug != "devices" {
			t.Fatalf("audit: %+v", f.audit.failures)
		}
	})
	t.Run("a request without a challenge signed by a live CA certificate is a renewal", func(t *testing.T) {
		f := newPKIFixture(t, models.ChallengeStatic, true)
		f.signers.issued = true
		status, _, err := f.send(t, pkimessage.MessagePKCSReq, csrWithChallenge(t, f.client.Key, ""))
		if err != nil || status != "0" || len(f.issuer.issued) != 1 || !f.issuer.issued[0].Renewal {
			t.Fatalf("status=%q err=%v issued=%+v", status, err, f.issuer.issued)
		}
	})
}

func TestPKIOperationDynamicChallengeIsSingleUse(t *testing.T) {
	f := newPKIFixture(t, models.ChallengeDynamic, false)
	f.store.PutDynamicChallenge(f.config.ID, models.HashDynamicChallenge("one-time"), time.Now().Add(time.Hour))
	csr := csrWithChallenge(t, f.client.Key, "one-time")
	if status, _, err := f.send(t, pkimessage.MessagePKCSReq, csr); err != nil || status != "0" {
		t.Fatalf("first use: %q %v", status, err)
	}
	if status, info, err := f.send(t, pkimessage.MessagePKCSReq, csr); err != nil || status != "2" || info != pkimessage.FailBadRequest {
		t.Fatalf("second use: %q %q %v", status, info, err)
	}
	if len(f.issuer.issued) != 1 || f.store.PendingDynamicChallenges() != 0 {
		t.Fatalf("issued=%d pending=%d", len(f.issuer.issued), f.store.PendingDynamicChallenges())
	}
}

func TestPKIOperationRenewalReqNeedsRenewalEnabled(t *testing.T) {
	f := newPKIFixture(t, models.ChallengeStatic, false)
	status, info, err := f.send(t, pkimessage.MessageRenewalReq, csrWithChallenge(t, f.client.Key, ""))
	if err != nil || status != "2" || info != pkimessage.FailBadRequest || len(f.issuer.issued) != 0 {
		t.Fatalf("status=%q info=%q err=%v", status, info, err)
	}
}

func TestPKIOperationIntuneIsNotImplemented(t *testing.T) {
	f := newPKIFixture(t, models.ChallengeMicrosoftIntune, false)
	_, _, err := f.send(t, pkimessage.MessagePKCSReq, csrWithChallenge(t, f.client.Key, "x"))
	wantError(t, err, 501, "SCEP Microsoft Intune challenge validation is not available yet")
}

func TestPKIOperationGetCertInitial(t *testing.T) {
	f := newPKIFixture(t, models.ChallengeStatic, false)
	poll := func() (string, pkimessage.FailInfo) {
		t.Helper()
		status, info, err := f.send(t, pkimessage.MessageGetCertInitial, nil)
		if err != nil {
			t.Fatal(err)
		}
		return status, info
	}
	if status, info := poll(); status != "2" || info != pkimessage.FailBadCertID {
		t.Fatalf("unknown transaction: %q %q", status, info)
	}
	f.store.PutTransaction(f.profileID, "txn-1", models.Transaction{SignerCertificateDER: f.client.Certificate.Raw, ExpiresAt: time.Now().Add(-time.Minute)})
	if status, info := poll(); status != "2" || info != pkimessage.FailBadTime {
		t.Fatalf("expired: %q %q", status, info)
	}
	requestID := uuid.New()
	f.store.PutTransaction(f.profileID, "txn-1", models.Transaction{SignerCertificateDER: f.client.Certificate.Raw, CertificateRequestID: &requestID, ExpiresAt: time.Now().Add(time.Hour)})
	if status, info := poll(); status != "2" || info != pkimessage.FailBadRequest {
		t.Fatalf("missing request: %q %q", status, info)
	}
	f.requests.requests[requestID] = &service.CertificateRequest{Status: models.RequestPendingApproval}
	if status, _ := poll(); status != "3" {
		t.Fatalf("pending: %q", status)
	}
	f.requests.requests[requestID] = &service.CertificateRequest{Status: models.RequestIssued, Certificate: f.client.Certificate.Raw}
	if status, _ := poll(); status != "0" {
		t.Fatalf("issued: %q", status)
	}
	f.requests.requests[requestID] = &service.CertificateRequest{Status: "failed"}
	if status, info := poll(); status != "2" || info != pkimessage.FailBadRequest {
		t.Fatalf("failed: %q %q", status, info)
	}
}
