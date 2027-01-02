package service_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmip/models"
	"github.com/infisical/api/internal/domain/kms/kmip/service"
	kmiptest "github.com/infisical/api/internal/domain/kms/kmip/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type harness struct {
	svc        *service.Service
	store      *kmiptest.FakeStore
	permission *kmiptest.FakePermission
	license    *kmiptest.FakeLicense
	keys       *kmiptest.FakeKeys
	metrics    *kmiptest.FakeMetrics
	fips       bool
	now        time.Time
	actor      *auth.Identity
	projectID  string
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{
		store: kmiptest.NewFakeStore(), permission: &kmiptest.FakePermission{Denied: map[service.Action]bool{}},
		license: &kmiptest.FakeLicense{}, keys: kmiptest.NewFakeKeys(), metrics: &kmiptest.FakeMetrics{},
		now:   time.Now(),
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}, projectID: uuid.NewString(),
	}
	h.store.AddProject(h.projectID, h.actor.OrgID)
	h.svc = service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: h.store, Tx: pgtx.NewInMemoryRunner(service.Stores{Kmip: h.store}, h.store.Snapshot),
		ProjectPermission: h.permission, OrgPermission: h.permission, License: h.license, OrgCiphers: kmiptest.FakeCiphers{},
		Keys: h.keys, Metrics: h.metrics, FIPS: func() bool { return h.fips }, Now: func() time.Time { return h.now },
	})
	return h
}

func (h *harness) client(t *testing.T, permissions ...models.Permission) *models.Client {
	t.Helper()
	client, err := h.svc.CreateClient(t.Context(), h.actor, service.CreateClientInput{ProjectID: h.projectID, Name: "client", Permissions: permissions})
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func (h *harness) clientCount(t *testing.T) int {
	t.Helper()
	_, total, err := h.store.ListClients(t.Context(), models.ClientListQuery{ProjectID: h.projectID})
	if err != nil {
		t.Fatal(err)
	}
	return total
}

// wantErr asserts an API error with the given status and message.
func wantErr(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) {
		t.Fatalf("got %v, want a %d %q", err, status, message)
	}
	if apiErr.Status != status || apiErr.Message != message {
		t.Fatalf("got %d %q, want %d %q", apiErr.Status, apiErr.Message, status, message)
	}
}

func TestCreateClient(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	in := service.CreateClientInput{ProjectID: h.projectID, Name: "c", Permissions: []models.Permission{models.PermissionGet}}

	h.fips = true
	_, err := h.svc.CreateClient(ctx, h.actor, in)
	wantErr(t, err, 400, "KMIP is currently not supported in FIPS mode of operation.")
	if len(h.permission.Asked) != 0 {
		t.Fatal("FIPS is refused before the permission check")
	}
	h.fips = false

	h.permission.Denied[service.ActionCreateClients] = true
	h.license.Missing = true
	if _, err = h.svc.CreateClient(ctx, h.actor, in); err == nil || !strings.Contains(err.Error(), "denied") {
		t.Fatalf("permission is checked before the plan: %v", err)
	}
	h.permission.Denied = map[service.Action]bool{}
	_, err = h.svc.CreateClient(ctx, h.actor, in)
	wantErr(t, err, 400, "Failed to create KMIP client. Upgrade your plan to enterprise.")
	if h.clientCount(t) != 0 {
		t.Fatal("a refused create must store nothing")
	}

	h.license.Missing = false
	created, err := h.svc.CreateClient(ctx, h.actor, in)
	if err != nil || created.Name != "c" || !created.May(models.PermissionGet) || h.clientCount(t) != 1 {
		t.Fatalf("create: %+v %v", created, err)
	}
}

func TestUpdateDeleteGetListClient(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	client := h.client(t, models.PermissionGet)
	missing := uuid.New()
	update := service.UpdateClientInput{ID: client.ID, Name: "renamed", Permissions: []models.Permission{models.PermissionCreate}}

	_, err := h.svc.UpdateClient(ctx, h.actor, service.UpdateClientInput{ID: missing, Name: "x"})
	wantErr(t, err, 404, "KMIP client with ID "+missing.String()+" does not exist")

	h.license.Missing = true
	h.permission.Denied[service.ActionUpdateClients] = true
	_, err = h.svc.UpdateClient(ctx, h.actor, update)
	wantErr(t, err, 400, "Failed to update KMIP client. Upgrade your plan to enterprise.")
	h.license.Missing = false
	if _, err = h.svc.UpdateClient(ctx, h.actor, update); err == nil {
		t.Fatal("update without permission")
	}
	if kept, _ := h.store.FindClient(ctx, client.ID); kept.Name != "client" || !kept.May(models.PermissionGet) {
		t.Fatalf("a refused update must change nothing: %+v", kept)
	}
	h.permission.Denied = map[service.Action]bool{}
	updated, err := h.svc.UpdateClient(ctx, h.actor, update)
	if err != nil || updated.Name != "renamed" || !updated.May(models.PermissionCreate) {
		t.Fatalf("update: %+v %v", updated, err)
	}

	_, err = h.svc.GetClient(ctx, h.actor, missing)
	wantErr(t, err, 404, "KMIP client with ID "+missing.String()+" does not exist")
	h.permission.Denied[service.ActionReadClients] = true
	if _, err = h.svc.GetClient(ctx, h.actor, client.ID); err == nil {
		t.Fatal("get without permission")
	}
	if _, _, err = h.svc.ListClients(ctx, h.actor, models.ClientListQuery{ProjectID: h.projectID}); err == nil {
		t.Fatal("list without permission")
	}
	h.permission.Denied = map[service.Action]bool{}
	if got, err := h.svc.GetClient(ctx, h.actor, client.ID); err != nil || got.ID != client.ID {
		t.Fatalf("get: %v", err)
	}
	if list, total, err := h.svc.ListClients(ctx, h.actor, models.ClientListQuery{ProjectID: h.projectID, Limit: 10}); err != nil || total != 1 || len(list) != 1 {
		t.Fatalf("list: %d %v", total, err)
	}

	h.permission.Denied[service.ActionDeleteClients] = true
	if _, err = h.svc.DeleteClient(ctx, h.actor, client.ID); err == nil || h.clientCount(t) != 1 {
		t.Fatal("a refused delete must keep the client")
	}
	h.permission.Denied = map[service.Action]bool{}
	// Deleting needs no enterprise plan, so a downgraded organization can still clean up.
	h.license.Missing = true
	if deleted, err := h.svc.DeleteClient(ctx, h.actor, client.ID); err != nil || deleted.ID != client.ID || h.clientCount(t) != 0 {
		t.Fatalf("delete: %v", err)
	}
	_, err = h.svc.DeleteClient(ctx, h.actor, client.ID)
	wantErr(t, err, 404, "KMIP client with ID "+client.ID.String()+" does not exist")
}

func ecdsaCSR(t *testing.T) (string, *ecdsa.PrivateKey) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{Subject: pkix.Name{CommonName: "kmip-client"}}, key)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: der})), key
}

func parseCert(t *testing.T, certPEM string) *x509.Certificate {
	t.Helper()
	block, _ := pem.Decode([]byte(certPEM))
	if block == nil {
		t.Fatalf("not PEM: %q", certPEM)
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	return cert
}

func TestCreateClientCertificate(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	client := h.client(t)

	t.Run("issues a certificate for an ECDSA CSR", func(t *testing.T) {
		csr, key := ecdsaCSR(t)
		issued, err := h.svc.CreateClientCertificate(ctx, h.actor, service.CreateClientCertificateInput{ClientID: client.ID, TTL: "1h", CSR: csr})
		if err != nil {
			t.Fatal(err)
		}
		cert := parseCert(t, issued.Certificate)
		if !key.PublicKey.Equal(cert.PublicKey) || cert.Subject.CommonName != client.ID.String() || cert.Subject.OrganizationalUnit[0] != h.projectID {
			t.Fatalf("certificate does not carry the CSR's key and the client's subject: %+v", cert.Subject)
		}
		if issued.PrivateKey != "" || issued.ProjectID != h.projectID || len(issued.SerialNumber) != models.SerialNumberLength {
			t.Fatalf("issued: %+v", issued)
		}
		if strings.Count(issued.CertificateChain, "BEGIN CERTIFICATE") != 2 {
			t.Fatal("chain must hold the intermediate and the root")
		}
		stored, err := h.store.FindClientCertificateBySerials(ctx, []string{issued.SerialNumber})
		if err != nil || stored == nil || !stored.IssuedTo(client.ID) || stored.KeyAlgorithm != models.ECDSAP256 {
			t.Fatalf("stored certificate: %+v %v", stored, err)
		}
	})

	t.Run("generates the key when given an algorithm", func(t *testing.T) {
		issued, err := h.svc.CreateClientCertificate(ctx, h.actor, service.CreateClientCertificateInput{ClientID: client.ID, TTL: "30d", KeyAlgorithm: models.RSA2048})
		if err != nil || !strings.Contains(issued.PrivateKey, "BEGIN PRIVATE KEY") {
			t.Fatalf("managed issuance: %v", err)
		}
		if cert := parseCert(t, issued.Certificate); !cert.NotAfter.Equal(cert.NotBefore.Add(30 * 24 * time.Hour)) {
			t.Fatal("certificate lifetime must be the TTL")
		}
	})

	t.Run("rejections issue nothing", func(t *testing.T) {
		before := h.store.ClientCertificateCount()
		csr, _ := ecdsaCSR(t)
		in := service.CreateClientCertificateInput{ClientID: client.ID, TTL: "1h", CSR: csr}

		missing := uuid.New()
		_, err := h.svc.CreateClientCertificate(ctx, h.actor, service.CreateClientCertificateInput{ClientID: missing, TTL: "1h", CSR: csr})
		wantErr(t, err, 404, "KMIP client with ID "+missing.String()+" does not exist")

		h.license.Missing = true
		_, err = h.svc.CreateClientCertificate(ctx, h.actor, in)
		wantErr(t, err, 400, "Failed to create KMIP client. Upgrade your plan to enterprise.")
		h.license.Missing = false

		h.permission.Denied[service.ActionGenerateClientCertificates] = true
		if _, err = h.svc.CreateClientCertificate(ctx, h.actor, in); err == nil {
			t.Fatal("issuance without permission")
		}
		h.permission.Denied = map[service.Action]bool{}

		_, err = h.svc.CreateClientCertificate(ctx, h.actor, service.CreateClientCertificateInput{ClientID: client.ID, TTL: "1h"})
		wantErr(t, err, 400, "keyAlgorithm is required when not providing a CSR")

		// A CSR whose signature does not match its key.
		block, _ := pem.Decode([]byte(csr))
		block.Bytes[len(block.Bytes)-1] ^= 0xff
		_, err = h.svc.CreateClientCertificate(ctx, h.actor, service.CreateClientCertificateInput{ClientID: client.ID, TTL: "1h", CSR: string(pem.EncodeToMemory(block))})
		wantErr(t, err, 400, "Invalid CSR signature")

		_, err = h.svc.CreateClientCertificate(ctx, h.actor, service.CreateClientCertificateInput{ClientID: client.ID, TTL: "1h", CSR: "not a csr"})
		wantErr(t, err, 500, "Failed to parse CSR")

		_, err = h.svc.CreateClientCertificate(ctx, h.actor, service.CreateClientCertificateInput{ClientID: client.ID, TTL: "11y", CSR: csr})
		wantErr(t, err, 400, "notAfter date is after CA certificate's notAfter date")

		_, err = h.svc.CreateClientCertificate(ctx, h.actor, service.CreateClientCertificateInput{ClientID: client.ID, TTL: "1h", KeyAlgorithm: models.MLDSA65})
		var apiErr *errutil.Error
		if !errors.As(err, &apiErr) || apiErr.Status != 501 {
			t.Fatalf("ML-DSA issuance must be a 501: %v", err)
		}

		if h.store.ClientCertificateCount() != before {
			t.Fatal("a refused issuance must store no certificate")
		}
	})
}

func TestHierarchyIsCreatedOnceAndStoredEncrypted(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	client := h.client(t)
	in := service.CreateClientCertificateInput{ClientID: client.ID, TTL: "1h", KeyAlgorithm: models.ECDSAP256}
	first, err := h.svc.CreateClientCertificate(ctx, h.actor, in)
	if err != nil {
		t.Fatal(err)
	}
	config, err := h.store.FindOrgConfig(ctx, h.actor.OrgID)
	if err != nil || config == nil || config.CAKeyAlgorithm != models.RSA2048 {
		t.Fatalf("org config: %+v %v", config, err)
	}
	if _, err := x509.ParseCertificate(config.EncryptedRootCACertificate); err == nil {
		t.Fatal("the root certificate must not be stored in the clear")
	}
	second, err := h.svc.CreateClientCertificate(ctx, h.actor, in)
	if err != nil {
		t.Fatal(err)
	}
	if first.CertificateChain != second.CertificateChain {
		t.Fatal("the second issuance must reuse the organization's authorities")
	}
	if again, _ := h.store.FindOrgConfig(ctx, h.actor.OrgID); again.ID != config.ID {
		t.Fatal("org config was recreated")
	}
}

func TestRegisterServer(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	in := service.RegisterServerInput{HostnamesOrIPs: "localhost, 10.0.0.1", TTL: "1y"}

	_, err := h.svc.RegisterServer(ctx, h.actor, service.RegisterServerInput{HostnamesOrIPs: "localhost", TTL: "soon"})
	wantErr(t, err, 400, "KMIP server certificate TTL 'soon' is not a valid duration.")
	_, err = h.svc.RegisterServer(ctx, h.actor, service.RegisterServerInput{HostnamesOrIPs: "localhost", TTL: "30m"})
	wantErr(t, err, 400, "KMIP server certificate TTL '30m' is below the 1 hour minimum. Update the server's TTL before connecting.")

	h.permission.NoProxy = true
	if _, err = h.svc.RegisterServer(ctx, h.actor, in); err == nil {
		t.Fatal("a machine identity needs the KMIP proxy permission")
	}
	if h.store.ServerCertificateCount() != 0 {
		t.Fatal("a refused registration must store no certificate")
	}

	// A KMIP server's own token is its authorization.
	server := &auth.Identity{Actor: auth.ActorTypeKmipServer, ActorID: uuid.New(), OrgID: h.actor.OrgID}
	registration, err := h.svc.RegisterServer(ctx, server, in)
	if err != nil {
		t.Fatal(err)
	}
	cert := parseCert(t, registration.Certificate)
	if cert.Subject.CommonName != service.DefaultServerCommonName || cert.DNSNames[0] != "localhost" || cert.IPAddresses[0].String() != "10.0.0.1" {
		t.Fatalf("server certificate: %+v", cert.Subject)
	}
	if _, isRSA := cert.PublicKey.(interface{ Size() int }); !isRSA {
		t.Fatal("the key algorithm defaults to the authorities' RSA")
	}
	if strings.Count(registration.CertificateChain, "BEGIN CERTIFICATE") != 2 || strings.Count(registration.ClientCertificateChain, "BEGIN CERTIFICATE") != 2 {
		t.Fatal("chains must each hold an intermediate and the root")
	}

	publicKey, err := h.svc.ServerCertificateBySerialNumber(ctx, h.actor.OrgID, registration.ServerCertificateSerialNumber)
	if err != nil || publicKey.KeyAlgorithm != models.RSA2048 || !strings.HasPrefix(publicKey.PublicKey, "-----BEGIN PUBLIC KEY-----") {
		t.Fatalf("server public key: %+v %v", publicKey, err)
	}
	_, err = h.svc.ServerCertificateBySerialNumber(ctx, uuid.New(), registration.ServerCertificateSerialNumber)
	wantErr(t, err, 404, "Server certificate not found")

	h.permission.NoProxy = false
	_, err = h.svc.RegisterServer(ctx, h.actor, service.RegisterServerInput{HostnamesOrIPs: "admin@example.com", TTL: "1y"})
	wantErr(t, err, 400, `Cannot issue a KMIP server certificate for "admin@example.com". `+models.HostnamesOrIPsMessage+".")

	h.license.Missing = true
	_, err = h.svc.RegisterServer(ctx, h.actor, in)
	wantErr(t, err, 400, "Failed to register KMIP server. Upgrade your plan to enterprise.")
	if h.store.ServerCertificateCount() != 1 {
		t.Fatal("refused registrations must store no certificate")
	}
}

func TestValidateSessionCertificates(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	client, other := h.client(t), h.client(t)
	issued, err := h.svc.CreateClientCertificate(ctx, h.actor, service.CreateClientCertificateInput{ClientID: client.ID, TTL: "1h", KeyAlgorithm: models.ECDSAP256})
	if err != nil {
		t.Fatal(err)
	}
	registration, err := h.svc.RegisterServer(ctx, h.actor, service.RegisterServerInput{HostnamesOrIPs: "localhost", TTL: "1y"})
	if err != nil {
		t.Fatal(err)
	}
	session := service.SessionCertificates{
		OrgID: h.actor.OrgID, ClientID: client.ID,
		// The daemon sends the client serial in decimal and the server serial as upper-case hex.
		ClientCertificateSerialNumber: parseCert(t, issued.Certificate).SerialNumber.String(),
		ServerCertificateSerialNumber: strings.ToUpper(registration.ServerCertificateSerialNumber),
	}
	if err := h.svc.ValidateSessionCertificates(ctx, session); err != nil {
		t.Fatal(err)
	}

	wrongServer := session
	wrongServer.ServerCertificateSerialNumber = "abc"
	wantErr(t, h.svc.ValidateSessionCertificates(ctx, wrongServer), 403, "Invalid KMIP server certificate")
	otherOrg := session
	otherOrg.OrgID = uuid.New()
	wantErr(t, h.svc.ValidateSessionCertificates(ctx, otherOrg), 403, "Invalid KMIP server certificate")

	wrongClient := session
	wrongClient.ClientID = other.ID
	wantErr(t, h.svc.ValidateSessionCertificates(ctx, wrongClient), 403, "Client certificate does not match the specified KMIP client")
	unknown := session
	unknown.ClientCertificateSerialNumber = "not a serial"
	wantErr(t, h.svc.ValidateSessionCertificates(ctx, unknown), 403, "Client certificate does not match the specified KMIP client")

	h.now = h.now.Add(2 * time.Hour)
	wantErr(t, h.svc.ValidateSessionCertificates(ctx, session), 403, "Client certificate has expired")
}
