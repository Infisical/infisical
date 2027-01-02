package pki

import (
	"crypto/x509"
	"encoding/pem"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func plain(b []byte) ([]byte, error) { return b, nil }

func parsePEM(t *testing.T, text string) *x509.Certificate {
	t.Helper()
	block, _ := pem.Decode([]byte(text))
	if block == nil {
		t.Fatalf("not PEM: %q", text)
	}
	certificate, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	return certificate
}

// poolOf trusts every certificate of a chain, as relays and gateways do with the chain they are
// handed. The stored roots carry no basic constraints, so a verifier that walked up to the root
// and checked it as a CA would refuse it.
func poolOf(t *testing.T, chain string) *x509.CertPool {
	t.Helper()
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM([]byte(chain)) {
		t.Fatalf("no certificates in %q", chain)
	}
	return pool
}

func TestRelayCredentials_ChainToTheirTrustDomain(t *testing.T) {
	now := time.Now()
	instanceCA, err := GenerateInstanceRelayCA(now, plain)
	if err != nil {
		t.Fatal(err)
	}
	instance, err := DecryptInstanceRelayCA(instanceCA, plain)
	if err != nil {
		t.Fatal(err)
	}
	orgCA, err := GenerateOrgRelayCA(now, "org-1", instance, plain)
	if err != nil {
		t.Fatal(err)
	}
	orgSet, err := DecryptOrgRelayCA(orgCA, plain)
	if err != nil {
		t.Fatal(err)
	}
	orgID := "org-1"

	cases := []struct {
		name         string
		cas          *RelayCASet
		orgID        *string
		organization string
	}{
		{"instance", &instance.RelayCASet, nil, "Infisical"},
		{"org", orgSet, &orgID, "org-1"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			server, err := IssueRelayServerCredentials(now, "relay.example.com", tc.orgID, tc.cas)
			if err != nil {
				t.Fatal(err)
			}
			client, err := IssueRelayClientCredentials(now, RelayClientRequest{
				GatewayID: "gw-id", GatewayName: "gw-name", OrgID: "org-1", OrgName: "acme",
			}, tc.cas)
			if err != nil {
				t.Fatal(err)
			}

			serverCertificate := parsePEM(t, server.ServerCertificate)
			// The attribute order is part of the certificate: CN, O, OU.
			names := serverCertificate.Subject.Names
			if len(names) != 3 || names[0].Value != "relay.example.com" || names[1].Value != tc.organization || names[2].Value != "Relay" {
				t.Fatalf("server subject = %v", names)
			}
			if _, err := serverCertificate.Verify(x509.VerifyOptions{
				Roots: poolOf(t, client.ServerCertificateChain), DNSName: "relay.example.com", CurrentTime: now,
			}); err != nil {
				t.Fatalf("the client cannot verify the relay: %v", err)
			}
			if lifetime := serverCertificate.NotAfter.Sub(serverCertificate.NotBefore); lifetime < 24*time.Hour || lifetime > 26*time.Hour {
				t.Fatalf("server certificate lives %s", lifetime)
			}

			clientCertificate := parsePEM(t, client.ClientCertificate)
			if _, err := clientCertificate.Verify(x509.VerifyOptions{
				Roots: poolOf(t, server.ClientCertificateChain), CurrentTime: now, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
			}); err != nil {
				t.Fatalf("the relay cannot verify the client: %v", err)
			}
			if clientCertificate.Subject.CommonName != "gw-id" || clientCertificate.Subject.Organization[0] != "acme-org-1" {
				t.Fatalf("client subject = %s", clientCertificate.Subject)
			}
			var gatewayInfo string
			for _, ext := range clientCertificate.Extensions {
				if ext.Id.Equal(oidRelayConnectingGatewayInfo) {
					gatewayInfo = string(ext.Value)
				}
			}
			if gatewayInfo != `{"name":"gw-name"}` {
				t.Fatalf("gateway info extension = %q", gatewayInfo)
			}
			if lifetime := clientCertificate.NotAfter.Sub(clientCertificate.NotBefore); lifetime != 9*time.Minute {
				t.Fatalf("client certificate lives %s, want the five minutes plus the skew at both ends", lifetime)
			}
			if strings.HasSuffix(server.ServerCertificate, "\n") || !strings.HasSuffix(server.ServerPrivateKey, "-----END PRIVATE KEY-----\n") {
				t.Fatal("PEM framing differs from what relays already receive")
			}

			// The SSH host certificate is signed by the server CA the gateway is told to trust.
			gateway, err := IssueRelayGatewaySSHCredentials(now, "relay-1", []string{"gw-id", "gw-name"}, tc.cas)
			if err != nil {
				t.Fatal(err)
			}
			assertSSHCert(t, server.SSHServerCertificate, gateway.ServerCAPublicKey, ssh.HostCert, "relay-server", "relay.example.com:2222")
			assertSSHCert(t, gateway.ClientSSHCert, server.SSHClientCAPublicKey, ssh.UserCert, "client-relay-1", "gw-name")
			if _, err := ssh.ParsePrivateKey([]byte(server.SSHServerPrivateKey)); err != nil {
				t.Fatalf("SSH host key: %v", err)
			}
		})
	}
}

func assertSSHCert(t *testing.T, certificateLine, caPublicKey string, certType uint32, keyID, principal string) {
	t.Helper()
	parsed, comment, _, _, err := ssh.ParseAuthorizedKey([]byte(certificateLine))
	if err != nil {
		t.Fatal(err)
	}
	certificate, ok := parsed.(*ssh.Certificate)
	if !ok {
		t.Fatalf("%T is not a certificate", parsed)
	}
	ca, _, _, _, err := ssh.ParseAuthorizedKey([]byte(caPublicKey))
	if err != nil {
		t.Fatal(err)
	}
	checker := &ssh.CertChecker{}
	if err := checker.CheckCert(principal, certificate); err != nil {
		t.Fatalf("certificate is not valid for %s: %v", principal, err)
	}
	if string(certificate.SignatureKey.Marshal()) != string(ca.Marshal()) {
		t.Fatal("certificate is not signed by the CA the other side trusts")
	}
	if certificate.CertType != certType || certificate.KeyId != keyID || comment != "Infisical" ||
		certificate.Signature.Format != ssh.KeyAlgoRSASHA512 {
		t.Fatalf("certificate = type %d, key id %q, comment %q, signature %s", certificate.CertType, certificate.KeyId, comment, certificate.Signature.Format)
	}
}

func TestInstanceRelayCA_OrgCAIsNotTrustedByInstanceRelays(t *testing.T) {
	now := time.Now()
	instanceCA, err := GenerateInstanceRelayCA(now, plain)
	if err != nil {
		t.Fatal(err)
	}
	instance, _ := DecryptInstanceRelayCA(instanceCA, plain)
	orgCA, err := GenerateOrgRelayCA(now, "org-1", instance, plain)
	if err != nil {
		t.Fatal(err)
	}
	orgSet, _ := DecryptOrgRelayCA(orgCA, plain)

	orgClient, err := IssueRelayClientCredentials(now, RelayClientRequest{GatewayID: "gw", OrgID: "org-1", OrgName: "acme"}, orgSet)
	if err != nil {
		t.Fatal(err)
	}
	instanceServer, err := IssueRelayServerCredentials(now, "10.1.2.3", nil, &instance.RelayCASet)
	if err != nil {
		t.Fatal(err)
	}
	if ips := parsePEM(t, instanceServer.ServerCertificate).IPAddresses; len(ips) != 1 || ips[0].String() != "10.1.2.3" {
		t.Fatalf("an IP host must be an IP subject alternative name, got %v", ips)
	}
	// An instance relay trusts the instance client CA, not the shared root above it.
	anchors := x509.NewCertPool()
	anchors.AddCert(parsePEM(t, instanceServer.ClientCertificateChain))
	if _, err := parsePEM(t, orgClient.ClientCertificate).Verify(x509.VerifyOptions{
		Roots: anchors, CurrentTime: now, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}); err == nil {
		t.Fatal("an org's client certificate verified against the instance client CA")
	}
}
