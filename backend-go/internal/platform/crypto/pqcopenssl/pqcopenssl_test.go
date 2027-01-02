package pqcopenssl

import (
	"bytes"
	"context"
	"errors"
	"os"
	"strings"
	"testing"
)

// requireBinary skips when no PQC-capable OpenSSL is installed; CI runs these
// in the image that carries one (PQC_OPENSSL_BIN_PATH / PQC_OPENSSL_LIB_PATH).
func requireBinary(t *testing.T) {
	t.Helper()
	if availability := Check(context.Background()); !availability.Available {
		t.Skipf("PQC OpenSSL unavailable: %s", availability.Reason)
	}
}

func TestSignVerify_MLDSA(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()

	private, err := GenerateKey(ctx, "ML-DSA-44")
	if err != nil {
		t.Fatal(err)
	}
	public, err := DerivePublicKey(ctx, private)
	if err != nil {
		t.Fatal(err)
	}
	data := []byte("message")

	signature, err := Sign(ctx, private, data, "")
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := Verify(ctx, public, signature, data, ""); err != nil || !ok {
		t.Fatalf("valid signature: %v, %v", ok, err)
	}
	if ok, err := Verify(ctx, public, signature, []byte("other"), ""); err != nil || ok {
		t.Fatalf("tampered data: %v, %v", ok, err)
	}

	withContext, err := Sign(ctx, private, data, "ctx")
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := Verify(ctx, public, withContext, data, "ctx"); err != nil || !ok {
		t.Fatalf("context signature: %v, %v", ok, err)
	}
	if ok, err := Verify(ctx, public, withContext, data, ""); err != nil || ok {
		t.Fatalf("context signature without context: %v, %v", ok, err)
	}
}

func TestEncapsulateDecapsulate_MLKEM(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()

	private, err := GenerateKey(ctx, "ML-KEM-768")
	if err != nil {
		t.Fatal(err)
	}
	public, err := DerivePublicKey(ctx, private)
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := Encapsulate(ctx, public)
	if err != nil {
		t.Fatal(err)
	}
	if len(sealed.Ciphertext) != 1088 || len(sealed.SharedSecret) != 32 {
		t.Fatalf("ciphertext %d bytes, secret %d bytes", len(sealed.Ciphertext), len(sealed.SharedSecret))
	}
	secret, err := Decapsulate(ctx, private, sealed.Ciphertext)
	if err != nil || !bytes.Equal(secret, sealed.SharedSecret) {
		t.Fatalf("shared secrets differ: %v", err)
	}
}

func TestErrors(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()

	_, err := GenerateKey(ctx, "NOT-AN-ALGORITHM")
	var exitErr *ExitError
	if !errors.As(err, &exitErr) || exitErr.Code == 0 || !strings.HasPrefix(err.Error(), "PQC OpenSSL command failed (exit ") {
		t.Fatalf("unknown algorithm: %v", err)
	}

	if _, err := DerivePublicKey(ctx, []byte("not a key")); !errors.As(err, &exitErr) {
		t.Fatalf("malformed key: %v", err)
	}

	if _, err := Verify(ctx, []byte("not a key"), []byte("sig"), []byte("data"), ""); err == nil {
		t.Fatal("verifying with a malformed key must be an error, not a false")
	}

	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := GenerateKey(canceled, "ML-DSA-44"); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled context: %v", err)
	}
}

func TestTempFilesAreRemoved(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()

	// A private root: other packages' tests use the shared one at the same time.
	root, shared := t.TempDir(), tempRoot
	tempRoot = func() string { return root }
	t.Cleanup(func() { tempRoot = shared })

	private, _ := GenerateKey(ctx, "ML-DSA-44")
	if _, err := Sign(ctx, private, []byte("m"), ""); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		t.Errorf("left %s behind", entry.Name())
	}
}

func TestEnvironment_DropsSystemOpenSSLConfig(t *testing.T) {
	t.Setenv("OPENSSL_CONF", "/etc/ssl/fips.cnf")
	t.Setenv("OPENSSL_MODULES", "/usr/lib/ossl-modules")
	t.Setenv("LD_LIBRARY_PATH", "/custom/lib")

	var libraries string
	for _, entry := range environment() {
		if strings.HasPrefix(entry, "OPENSSL_CONF=") || strings.HasPrefix(entry, "OPENSSL_MODULES=") {
			t.Errorf("%s leaked into the PQC process", entry)
		}
		if value, ok := strings.CutPrefix(entry, "LD_LIBRARY_PATH="); ok {
			libraries = value
		}
	}
	if libraries != libPath()+":/custom/lib" {
		t.Errorf("LD_LIBRARY_PATH = %q", libraries)
	}
}
