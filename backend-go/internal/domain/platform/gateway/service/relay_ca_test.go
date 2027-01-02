package service

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	gatewaytest "github.com/infisical/api/internal/domain/platform/gateway/testing"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// prefixCipher marks ciphertext with the key it was made under, so a column decrypted with the
// wrong key fails instead of passing silently.
type prefixCipher string

func (c prefixCipher) Encrypt(plainText []byte) ([]byte, error) {
	return append([]byte(c), plainText...), nil
}

func (c prefixCipher) Decrypt(cipherText []byte) ([]byte, error) {
	if !strings.HasPrefix(string(cipherText), string(c)) {
		return nil, errors.New("ciphertext was made under another key")
	}
	return cipherText[len(c):], nil
}

type orgPrefixCiphers struct{}

func (orgPrefixCiphers) OrganizationCipher(_ context.Context, orgID string) (Cipher, error) {
	return prefixCipher("org:" + orgID + ":"), nil
}

type anyRelayHost struct{ err error }

func (h anyRelayHost) AssertRelayHostValid(context.Context, string) error { return h.err }

func newRelayCAService(t *testing.T, fake *gatewaytest.Fake, cas *gatewaytest.FakeCAs, hosts RelayHosts) *RelayCAService {
	t.Helper()
	stores := RelayCAStores{InstanceRelayCAs: cas.InstanceRelay(), OrgRelayCAs: cas.OrgRelay(), Locks: gatewaytest.NoLocks{}}
	return NewRelayCAService(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &RelayCADeps{
		Tx:     pgtx.NewInMemoryRunner(stores, cas.Snapshot),
		Relays: fake.Relays(), InstanceRelayCAs: stores.InstanceRelayCAs, OrgRelayCAs: stores.OrgRelayCAs,
		RootCipher: prefixCipher("root:"), OrgCiphers: orgPrefixCiphers{}, Hosts: hosts,
	})
}

func TestRelayCA_CreatedOnFirstUseAndReused(t *testing.T) {
	fake, cas := gatewaytest.NewFake(), gatewaytest.NewFakeCAs()
	svc := newRelayCAService(t, fake, cas, anyRelayHost{})
	ctx := t.Context()
	orgID := fake.AddOrg("acme", "")

	if _, err := svc.IssueServerCredentials(ctx, "relay.example.com", &orgID); err != nil {
		t.Fatal(err)
	}
	instance, _ := cas.InstanceRelay().Find(ctx, pgtx.Primary)
	org, _ := cas.OrgRelay().FindByOrg(ctx, orgID, pgtx.Primary)
	if instance == nil || org == nil {
		t.Fatal("an org's first use must store the instance CA and the org CA")
	}
	if instance.ID != models.InstanceRelayCAID {
		t.Fatalf("instance CA id = %s", instance.ID)
	}

	first, err := svc.IssueServerCredentials(ctx, "relay.example.com", &orgID)
	if err != nil {
		t.Fatal(err)
	}
	if again, _ := cas.OrgRelay().FindByOrg(ctx, orgID, pgtx.Primary); again != org {
		t.Fatal("a second use replaced the org CA")
	}
	if again, _ := cas.InstanceRelay().Find(ctx, pgtx.Primary); again != instance {
		t.Fatal("a second use replaced the instance CA")
	}
	instanceCredentials, err := svc.IssueServerCredentials(ctx, "relay.example.com", nil)
	if err != nil {
		t.Fatal(err)
	}
	if first.SSH.ClientCAPublicKey == instanceCredentials.SSH.ClientCAPublicKey {
		t.Fatal("an org relay and an instance relay share an SSH client CA")
	}
}

func TestRelayCA_ClientCredentialsFollowTheRelaysTrustDomain(t *testing.T) {
	fake, cas := gatewaytest.NewFake(), gatewaytest.NewFakeCAs()
	svc := newRelayCAService(t, fake, cas, anyRelayHost{})
	ctx := t.Context()
	orgID := fake.AddOrg("acme", "")
	insert := func(name string, relayOrgID *string) *models.Relay {
		relay, err := models.NewRelay(models.NewRelayInput{OrgID: relayOrgID, Name: name, Host: name + ".example.com"}, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		saved, err := fake.Relays().Insert(ctx, relay)
		if err != nil {
			t.Fatal(err)
		}
		return saved
	}
	instanceRelay, orgRelay := insert("instance-relay", nil), insert("org-relay", &orgID)

	request := RelayClientRequest{RelayID: instanceRelay.ID(), OrgID: orgID, OrgName: "acme", GatewayID: "gw-id", GatewayName: "gw"}
	credentials, err := svc.CredentialsForClient(ctx, request)
	if err != nil {
		t.Fatal(err)
	}
	if credentials.RelayHost != "instance-relay.example.com" {
		t.Fatalf("relay host = %s", credentials.RelayHost)
	}
	if org, _ := cas.OrgRelay().FindByOrg(ctx, orgID, pgtx.Primary); org != nil {
		t.Fatal("reaching an instance relay created an org CA")
	}

	request.RelayID = orgRelay.ID()
	if _, err := svc.CredentialsForClient(ctx, request); err != nil {
		t.Fatal(err)
	}
	if org, _ := cas.OrgRelay().FindByOrg(ctx, orgID, pgtx.Primary); org == nil {
		t.Fatal("reaching an org relay must use the org CA")
	}

	gatewayCredentials, err := svc.CredentialsForGateway(ctx, "instance-relay", orgID, "gw-id", "gw")
	if err != nil || gatewayCredentials.RelayHost != "instance-relay.example.com" {
		t.Fatalf("gateway credentials = %+v, %v", gatewayCredentials, err)
	}
	if _, err := svc.CredentialsForGateway(ctx, "missing", orgID, "gw-id", "gw"); err == nil || err.Error() != "Relay not found" {
		t.Fatalf("unknown relay = %v", err)
	}
}

func TestRelayCA_RefusedHostIssuesNothing(t *testing.T) {
	fake, cas := gatewaytest.NewFake(), gatewaytest.NewFakeCAs()
	refused := errors.New("host refused")
	svc := newRelayCAService(t, fake, cas, anyRelayHost{err: refused})
	ctx := t.Context()
	relay, err := models.NewRelay(models.NewRelayInput{Name: "instance-relay", Host: "10.0.0.1"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	saved, err := fake.Relays().Insert(ctx, relay)
	if err != nil {
		t.Fatal(err)
	}
	_, err = svc.CredentialsForClient(ctx, RelayClientRequest{RelayID: saved.ID(), OrgID: "org", OrgName: "acme"})
	if !errors.Is(err, refused) {
		t.Fatalf("err = %v", err)
	}
	if instance, _ := cas.InstanceRelay().Find(ctx, pgtx.Primary); instance != nil {
		t.Fatal("a refused host created the instance CA")
	}
}
