package totp

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

// otplibVectors is the output of testdata/gen_vectors.cjs, produced by the
// otplib version the TS backend depends on.
type otplibVectors struct {
	Tokens []struct {
		Secret        string    `json:"secret"`
		Epoch         int64     `json:"epoch"`
		Digits        int       `json:"digits"`
		Algorithm     Algorithm `json:"algorithm"`
		Step          int       `json:"step"`
		Token         string    `json:"token"`
		TimeRemaining int       `json:"timeRemaining"`
	} `json:"tokens"`
	InvalidSecrets []struct {
		Secret string `json:"secret"`
		Error  string `json:"error"`
	} `json:"invalidSecrets"`
	Verifications []struct {
		Secret string `json:"secret"`
		Epoch  int64  `json:"epoch"`
		Window int    `json:"window"`
		Token  string `json:"token"`
		Valid  bool   `json:"valid"`
	} `json:"verifications"`
	KeyURIs []struct {
		AccountName string `json:"accountName"`
		Issuer      string `json:"issuer"`
		Secret      string `json:"secret"`
		URI         string `json:"uri"`
	} `json:"keyURIs"`
	GeneratedSecrets []string `json:"generatedSecrets"`
}

func loadVectors(t *testing.T) otplibVectors {
	t.Helper()
	raw, err := os.ReadFile("testdata/otplib_vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors otplibVectors
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatal(err)
	}
	return vectors
}

func TestGenerate_MatchesOtplib(t *testing.T) {
	vectors := loadVectors(t)
	if len(vectors.Tokens) == 0 {
		t.Fatal("no token vectors")
	}
	for _, v := range vectors.Tokens {
		a := Authenticator{Digits: v.Digits, Algorithm: v.Algorithm, Step: time.Duration(v.Step) * time.Second}
		at := time.UnixMilli(v.Epoch)
		token, err := a.Generate(v.Secret, at)
		if err != nil || token != v.Token {
			t.Errorf("Generate(%q, %d, %+v) = %q, %v; otplib gives %q", v.Secret, v.Epoch, a, token, err, v.Token)
		}
		if remaining := a.TimeRemaining(at); remaining != v.TimeRemaining {
			t.Errorf("TimeRemaining(%d, step %d) = %d; otplib gives %d", v.Epoch, v.Step, remaining, v.TimeRemaining)
		}
	}
}

func TestGenerate_RFC6238(t *testing.T) {
	// RFC 6238 appendix B, SHA-1 rows.
	const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" // "12345678901234567890"
	a := Authenticator{Digits: 8, Algorithm: SHA1, Step: 30 * time.Second}
	for unix, want := range map[int64]string{
		59: "94287082", 1111111109: "07081804", 1234567890: "89005924", 2000000000: "69279037", 20000000000: "65353130",
	} {
		if token, err := a.Generate(secret, time.Unix(unix, 0)); err != nil || token != want {
			t.Errorf("at %d: %q, %v; want %q", unix, token, err, want)
		}
	}
}

func TestGenerate_RejectsNonASCIISecret(t *testing.T) {
	for _, v := range loadVectors(t).InvalidSecrets {
		_, err := Default.Generate(v.Secret, time.Unix(0, 0))
		if !errors.Is(err, ErrInvalidSecret) || err.Error() != v.Error {
			t.Errorf("Generate(%q): %v; otplib throws %q", v.Secret, err, v.Error)
		}
		if ok, err := Default.Verify("123456", v.Secret, time.Unix(0, 0)); ok || !errors.Is(err, ErrInvalidSecret) {
			t.Errorf("Verify(%q) = %v, %v", v.Secret, ok, err)
		}
	}
}

func TestGenerate_RejectsUnsupportedParameters(t *testing.T) {
	for name, a := range map[string]Authenticator{
		"md5":        {Digits: 6, Algorithm: "md5", Step: 30 * time.Second},
		"no digits":  {Algorithm: SHA1, Step: 30 * time.Second},
		"ten digits": {Digits: 10, Algorithm: SHA1, Step: 30 * time.Second},
		"no step":    {Digits: 6, Algorithm: SHA1},
	} {
		if _, err := a.Generate("JBSWY3DPEHPK3PXP", time.Unix(0, 0)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	_, err := Authenticator{Digits: 6, Algorithm: "md5", Step: time.Minute}.Generate("A", time.Unix(0, 0))
	if err == nil || err.Error() != "Expecting algorithm to be one of sha1, sha256, sha512. Received md5." {
		t.Errorf("md5: %v", err)
	}
}

func TestVerify_MatchesOtplib(t *testing.T) {
	vectors := loadVectors(t)
	if len(vectors.Verifications) == 0 {
		t.Fatal("no verification vectors")
	}
	for _, v := range vectors.Verifications {
		a := Default
		a.Window = v.Window
		valid, err := a.Verify(v.Token, v.Secret, time.UnixMilli(v.Epoch))
		if err != nil || valid != v.Valid {
			t.Errorf("Verify(%q, window %d) = %v, %v; otplib gives %v", v.Token, v.Window, valid, err, v.Valid)
		}
	}
}

func TestUserMFA_AcceptsAdjacentStepsOnly(t *testing.T) {
	const secret = "JBSWY3DPEHPK3PXP"
	now := time.Unix(1767345123, 0)
	for offset, want := range map[time.Duration]bool{
		0: true, -30 * time.Second: true, 30 * time.Second: true, -60 * time.Second: false, 60 * time.Second: false,
	} {
		token, err := Default.Generate(secret, now.Add(offset))
		if err != nil {
			t.Fatal(err)
		}
		if ok, err := UserMFA.Verify(token, secret, now); err != nil || ok != want {
			t.Errorf("code from %s away: %v, %v; want %v", offset, ok, err, want)
		}
	}
}

func TestKeyURI_MatchesOtplib(t *testing.T) {
	for _, v := range loadVectors(t).KeyURIs {
		if uri := UserMFA.KeyURI(v.AccountName, v.Issuer, v.Secret); uri != v.URI {
			t.Errorf("KeyURI(%q, %q)\n got %s\nwant %s", v.AccountName, v.Issuer, uri, v.URI)
		}
	}
	got := Authenticator{Digits: 8, Algorithm: SHA256, Step: time.Minute}.KeyURI("bob", "", "ABC")
	if want := "otpauth://totp/bob:bob?secret=ABC&period=60&digits=8&algorithm=SHA256"; got != want {
		t.Errorf("no issuer: %s", got)
	}
}

func TestGenerateSecret(t *testing.T) {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
	check := func(secret string) {
		t.Helper()
		if len(secret) != 16 || strings.Trim(secret, alphabet) != "" {
			t.Errorf("secret %q is not 16 base32 characters", secret)
		}
		raw, err := decodeSecret(secret)
		if err != nil || len(raw) != 10 {
			t.Fatalf("decodeSecret(%q) = %d bytes, %v", secret, len(raw), err)
		}
		for _, b := range raw {
			if b >= 0x80 {
				t.Errorf("secret %q decodes to a byte with the top bit set", secret)
			}
		}
	}
	// Secrets made by otplib and by this package have the same shape.
	for _, secret := range loadVectors(t).GeneratedSecrets {
		check(secret)
	}
	seen := map[string]bool{}
	for range 50 {
		secret := GenerateSecret()
		check(secret)
		if seen[secret] {
			t.Errorf("secret %q generated twice", secret)
		}
		seen[secret] = true
		token, err := Default.Generate(secret, time.Now())
		if err != nil || len(token) != 6 {
			t.Errorf("generated secret unusable: %q, %v", token, err)
		}
	}
}
