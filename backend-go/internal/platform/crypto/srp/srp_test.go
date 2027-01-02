package srp

import (
	"encoding/hex"
	"errors"
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

type fixture struct {
	Email, Password, Salt, Verifier   string
	ServerPrivateKey, ServerPublicKey string
	ClientPublicKey, ClientProof      string
	ProofAccepted                     bool
}

func load(t *testing.T) fixture {
	var f fixture
	vectors.Load(t, "srp", &f)
	if !f.ProofAccepted {
		t.Fatal("fixture was not accepted by the TS server")
	}
	return f
}

func TestVerifier_MatchesJsrpClient(t *testing.T) {
	f := load(t)
	salt, err := hex.DecodeString(f.Salt)
	if err != nil {
		t.Fatal(err)
	}
	got := verifierForSalt(f.Email, f.Password, salt)
	if got.Salt != f.Salt || got.Verifier != f.Verifier {
		t.Errorf("verifier mismatch:\n got %s\nwant %s", got.Verifier, f.Verifier)
	}
}

func TestServerKey_MatchesJsrpServer(t *testing.T) {
	f := load(t)
	got := serverKeyFromPrivate(decodeHexInt(f.ServerPrivateKey), f.Verifier)
	if got.PublicKey != f.ServerPublicKey || got.PrivateKey != f.ServerPrivateKey {
		t.Errorf("server public key mismatch:\n got %s\nwant %s", got.PublicKey, f.ServerPublicKey)
	}
}

func TestCheckClientProof_AcceptsJsrpClient(t *testing.T) {
	f := load(t)
	ok, err := CheckClientProof(f.Verifier, f.ServerPrivateKey, f.ClientPublicKey, f.ClientProof)
	if err != nil || !ok {
		t.Fatalf("got %v, %v", ok, err)
	}
}

func TestCheckClientProof_Rejections(t *testing.T) {
	f := load(t)

	flipped := "0" + f.ClientProof[1:]
	if flipped == f.ClientProof {
		flipped = "1" + f.ClientProof[1:]
	}
	if ok, err := CheckClientProof(f.Verifier, f.ServerPrivateKey, f.ClientPublicKey, flipped); err != nil || ok {
		t.Errorf("wrong proof: %v, %v", ok, err)
	}

	other := GenerateVerifier(f.Email, "another password")
	if ok, err := CheckClientProof(other.Verifier, f.ServerPrivateKey, f.ClientPublicKey, f.ClientProof); err != nil || ok {
		t.Errorf("wrong verifier: %v, %v", ok, err)
	}

	for name, a := range map[string]string{"zero": "00", "empty": "", "multiple of N": strings.ToLower(groupModulus4096)} {
		_, err := CheckClientProof(f.Verifier, f.ServerPrivateKey, a, f.ClientProof)
		if !errors.Is(err, ErrInvalidClientPublicKey) || err.Error() != "Invalid A value, abort" {
			t.Errorf("A = %s: err = %v", name, err)
		}
	}
}

func TestGenerateServerKey_FreshPerCall(t *testing.T) {
	f := load(t)
	first, err := GenerateServerKey(f.Verifier)
	if err != nil {
		t.Fatal(err)
	}
	second, _ := GenerateServerKey(f.Verifier)
	if first.PrivateKey == second.PrivateKey || first.PublicKey == second.PublicKey {
		t.Fatal("two logins shared an ephemeral key")
	}
	if len(first.PublicKey) != 1024 {
		t.Errorf("public key is %d hex digits, want 1024", len(first.PublicKey))
	}
}

func TestGenerateVerifier_Shape(t *testing.T) {
	got := GenerateVerifier("a@b.c", "pw")
	if len(got.Salt) != 64 || len(got.Verifier) != 1024 {
		t.Errorf("salt %d digits, verifier %d digits", len(got.Salt), len(got.Verifier))
	}
	if again := GenerateVerifier("a@b.c", "pw"); again.Salt == got.Salt {
		t.Error("salt reused")
	}
}
