package directory

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"io"
	"log/slog"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/service"
	"github.com/infisical/api/internal/platform/egress"
)

func TestCnOf(t *testing.T) {
	cases := []struct {
		dn, cn string
		ok     bool
	}{
		{"cn=Engineering,ou=groups,dc=example,dc=com", "Engineering", true},
		{"CN=Ops,DC=example,DC=com", "Ops", true},
		{"ou=groups,cn=nested,dc=example,dc=com", "nested", true},
		{`cn=Doe\, Jane,dc=example,dc=com`, "Doe, Jane", true},
		{"ou=groups,dc=example,dc=com", "", false},
	}
	for _, tc := range cases {
		cn, ok := cnOf(tc.dn)
		if cn != tc.cn || ok != tc.ok {
			t.Errorf("cnOf(%q) = %q, %v; want %q, %v", tc.dn, cn, ok, tc.cn, tc.ok)
		}
	}
}

func TestIsValidFilter(t *testing.T) {
	if !IsValidFilter("(|(memberUid=jane)(member=cn=jane,dc=example,dc=com))") {
		t.Error("a well-formed filter was refused")
	}
	if IsValidFilter("(uid=jane") {
		t.Error("an unbalanced filter was accepted")
	}
}

func selfSigned(t *testing.T) (certPEM, keyPEM string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "ldap.example.com"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})),
		string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}))
}

func TestTLSConfigFor(t *testing.T) {
	cert, key := selfSigned(t)

	t.Run("accepts a CA and a client pair", func(t *testing.T) {
		config, err := tlsConfigFor(&service.Server{CaCert: cert, ClientCertificate: cert, ClientKeyCertificate: key})
		if err != nil {
			t.Fatal(err)
		}
		if config.RootCAs == nil || len(config.Certificates) != 1 {
			t.Fatalf("config = %+v, want the CA pool and one client certificate", config)
		}
	})

	t.Run("no PEM fields trusts the system roots", func(t *testing.T) {
		config, err := tlsConfigFor(&service.Server{})
		if err != nil || config.RootCAs != nil || len(config.Certificates) != 0 {
			t.Fatalf("config = %+v, err = %v", config, err)
		}
	})

	rejections := []struct {
		name    string
		server  service.Server
		message string
	}{
		{"CA that is not a certificate", service.Server{CaCert: "nope"}, "Invalid CA Certificate. Expected a PEM-encoded X.509 certificate."},
		{"client certificate that is not a certificate", service.Server{ClientCertificate: key, ClientKeyCertificate: key}, "Invalid Client Certificate. Expected a PEM-encoded X.509 certificate."},
		{"client key that is not a key", service.Server{ClientCertificate: cert, ClientKeyCertificate: cert}, "Invalid Client Private Key. Expected a PEM-encoded private key."},
	}
	for _, tc := range rejections {
		t.Run("refuses a "+tc.name, func(t *testing.T) {
			_, err := tlsConfigFor(&tc.server)
			if err == nil || err.Error() != tc.message || !service.IsRefusal(err) {
				t.Fatalf("err = %v, want refusal %q", err, tc.message)
			}
		})
	}
}

type allowAll struct{}

func (allowAll) AssertURLAllowed(_ context.Context, _ string) error { return nil }

func TestInternalAddressIsRefused(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	server := &service.Server{URL: "ldap://127.0.0.1:1", BindDN: "cn=admin", BindPass: "x"}

	t.Run("self-hosted names the setting", func(t *testing.T) {
		_, err := New(logger, egress.Policy{}, allowAll{}, false).TestConnection(t.Context(), server)
		if err == nil || !service.IsRefusal(err) || !strings.HasSuffix(err.Error(), "set the ALLOW_INTERNAL_IP_CONNECTIONS environment variable to true.") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("cloud does not", func(t *testing.T) {
		_, err := New(logger, egress.Policy{}, allowAll{}, true).SearchGroups(t.Context(), server, "dc=example", "(cn=*)")
		if err == nil || err.Error() != "The LDAP server URL resolves to a private or local IP address, which is not allowed." {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("an unreachable server is a failed test, not an error", func(t *testing.T) {
		ok, err := New(logger, egress.Policy{AllowInternal: true}, allowAll{}, false).TestConnection(t.Context(), server)
		if ok || err != nil {
			t.Fatalf("ok = %v, err = %v", ok, err)
		}
	})
}
