package sshcert

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/infisical/api/internal/platform/errutil"
)

func TestInferKeyAlgorithm(t *testing.T) {
	for _, keyType := range []PublicKeyType{PublicKeyRSA, PublicKeyED25519, PublicKeyECDSAP256, PublicKeyECDSAP384} {
		got, err := InferKeyAlgorithm(string(keyType) + " AAAA comment")
		if err != nil || got != keyType {
			t.Fatalf("%s: %v %v", keyType, got, err)
		}
	}
	_, err := InferKeyAlgorithm("ssh-dss AAAA")
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Message != "Unsupported SSH key type 'ssh-dss'. Allowed types are RSA 2048, RSA 4096, ECDSA P256, ECDSA P384, and ED25519." {
		t.Fatalf("got %v", err)
	}
}

func TestKeyPairRoundTrip(t *testing.T) {
	for _, alg := range []KeyAlgorithm{KeyRSA2048, KeyECDSAP256, KeyECDSAP384, KeyED25519} {
		pair, err := CreateKeyPair(alg)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasSuffix(pair.PublicKey, " Infisical\n") {
			t.Fatalf("%s public key %q", alg, pair.PublicKey)
		}
		derived, err := PublicKeyOf(pair.PrivateKey)
		if err != nil || derived+"\n" != pair.PublicKey {
			t.Fatalf("%s derived %q, %v", alg, derived, err)
		}
	}
	if _, err := CreateKeyPair("DSA"); err == nil {
		t.Fatal("unknown algorithm accepted")
	}
}

func TestCreateCert(t *testing.T) {
	ca, _ := CreateKeyPair(KeyED25519)
	client, _ := CreateKeyPair(KeyECDSAP256)
	now := time.Unix(1_700_000_000, 0)
	cert, err := CreateCert(now, CertRequest{
		CAPrivateKey: ca.PrivateKey, ClientPublicKey: client.PublicKey, KeyID: "user-1:a.b",
		Principals: []string{"root", "ubuntu"}, TTL: 3599500 * time.Millisecond, CertType: CertUser,
	})
	if err != nil {
		t.Fatal(err)
	}
	if cert.TTLSeconds != 3600 || !strings.HasSuffix(cert.SignedPublicKey, " Infisical\n") {
		t.Fatalf("cert %+v", cert)
	}
	parsed, _, _, _, err := ssh.ParseAuthorizedKey([]byte(cert.SignedPublicKey))
	if err != nil {
		t.Fatal(err)
	}
	c := parsed.(*ssh.Certificate)
	if c.ValidAfter != uint64(now.Unix()-120) || c.ValidBefore != uint64(now.Unix()+3720) || c.CertType != ssh.UserCert || len(c.Permissions.Extensions) != 5 {
		t.Fatalf("validity %d-%d", c.ValidAfter, c.ValidBefore)
	}

	exact, _ := CreateCert(now, CertRequest{CAPrivateKey: ca.PrivateKey, ClientPublicKey: client.PublicKey, KeyID: "h",
		Principals: []string{"host"}, TTL: time.Hour, CertType: CertHost, EnforceExactExpiry: true, ClockSkew: 30 * time.Second})
	parsed, _, _, _, _ = ssh.ParseAuthorizedKey([]byte(exact.SignedPublicKey))
	c = parsed.(*ssh.Certificate)
	if c.ValidAfter != uint64(now.Unix()-30) || c.ValidBefore != uint64(now.Unix()+3600) || c.CertType != ssh.HostCert || len(c.Permissions.Extensions) != 0 {
		t.Fatalf("exact validity %d-%d", c.ValidAfter, c.ValidBefore)
	}
}

func TestCreateCertRejections(t *testing.T) {
	ca, _ := CreateKeyPair(KeyED25519)
	client, _ := CreateKeyPair(KeyED25519)
	base := CertRequest{CAPrivateKey: ca.PrivateKey, ClientPublicKey: client.PublicKey, KeyID: "k", TTL: time.Hour}
	cases := map[string]func(*CertRequest){
		"Failed to create SSH certificate due to missing TTL":                                                        func(r *CertRequest) { r.TTL = 0 },
		"Failed to create SSH certificate due to a clock skew that is not a whole number of seconds above zero":      func(r *CertRequest) { r.ClockSkew = 1500 * time.Millisecond },
		"Failed to validate Key ID because it can only contain alphanumeric characters and hyphens, with no spaces.": func(r *CertRequest) { r.KeyID = "a b" },
		"keyId can only be up to 50 characters long.":                                                                func(r *CertRequest) { r.KeyID = strings.Repeat("a", 51) },
		"Failed to validate SSH public key format: could not be parsed.":                                             func(r *CertRequest) { r.ClientPublicKey = "ssh-ed25519 notbase64" },
	}
	for want, mutate := range cases {
		in := base
		mutate(&in)
		_, err := CreateCert(time.Now(), in)
		var apiErr *errutil.Error
		if !errors.As(err, &apiErr) || apiErr.Status != 400 || apiErr.Message != want {
			t.Errorf("want %q, got %v", want, err)
		}
	}
}

// TestMatchesSSHKeygen checks the output against the ssh-keygen the TS backend shelled out to.
func TestMatchesSSHKeygen(t *testing.T) {
	keygen, err := exec.LookPath("ssh-keygen")
	if err != nil {
		t.Skip("ssh-keygen not installed")
	}
	dir := t.TempDir()
	ca, _ := CreateKeyPair(KeyRSA2048)
	client, _ := CreateKeyPair(KeyED25519)
	caFile := filepath.Join(dir, "ca")
	_ = os.WriteFile(caFile, []byte(ca.PrivateKey), 0o600)
	out, err := exec.Command(keygen, "-y", "-f", caFile).Output()
	if err != nil || strings.TrimSpace(string(out))+"\n" != ca.PublicKey {
		t.Fatalf("ssh-keygen -y: %q %v", out, err)
	}
	cert, err := CreateCert(time.Now(), CertRequest{CAPrivateKey: ca.PrivateKey, ClientPublicKey: client.PublicKey, KeyID: "k", Principals: []string{"p"}, TTL: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	certFile := filepath.Join(dir, "k-cert.pub")
	_ = os.WriteFile(certFile, []byte(cert.SignedPublicKey), 0o600)
	listing, err := exec.Command(keygen, "-L", "-f", certFile).CombinedOutput()
	if err != nil || !strings.Contains(string(listing), "using rsa-sha2-512") || !strings.Contains(string(listing), "Serial: "+cert.SerialNumber) {
		t.Fatalf("ssh-keygen -L: %s %v", listing, err)
	}
}
