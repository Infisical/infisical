package password

import (
	"errors"
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
	"github.com/infisical/api/internal/platform/errutil"
)

type fixture struct {
	Password     string
	LongPassword string
	Bcrypt       string
	BcryptLong   string
	FIPS         string `json:"fips"`
}

func load(t *testing.T) fixture {
	var f fixture
	vectors.Load(t, "password", &f)
	return f
}

func TestCompareBcrypt_TypeScriptHashes(t *testing.T) {
	f := load(t)
	if !CompareBcrypt(f.Password, f.Bcrypt) {
		t.Error("rejected the password the TS hash was made from")
	}
	if CompareBcrypt(f.Password+"x", f.Bcrypt) {
		t.Error("accepted a different password")
	}
	// bcrypt only reads the first 72 bytes; the Node library truncates silently.
	if !CompareBcrypt(f.LongPassword, f.BcryptLong) {
		t.Error("rejected an 80-byte password hashed by TS")
	}
	if CompareBcrypt(f.Password, "not a hash") {
		t.Error("accepted a malformed hash")
	}
}

func TestHashBcrypt_FormatAndRoundTrip(t *testing.T) {
	f := load(t)
	hash, err := HashBcrypt(f.Password, 4)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(hash, "$2b$04$") || len(hash) != len(f.Bcrypt) {
		t.Fatalf("hash %q does not have the Node bcrypt shape of %q", hash, f.Bcrypt)
	}
	if !CompareBcrypt(f.Password, hash) {
		t.Error("round trip failed")
	}

	long, err := HashBcrypt(f.LongPassword, 4)
	if err != nil {
		t.Fatal(err)
	}
	if !CompareBcrypt(f.LongPassword, long) {
		t.Error("round trip of an 80-byte password failed")
	}
}

func TestCompareFIPS_TypeScriptHash(t *testing.T) {
	f := load(t)
	if !CompareFIPS(f.Password, f.FIPS) {
		t.Error("rejected the password the TS hash was made from")
	}
	if CompareFIPS(f.Password+"x", f.FIPS) {
		t.Error("accepted a different password")
	}
}

func TestHashFIPS_FormatAndRoundTrip(t *testing.T) {
	hash, err := HashFIPS("pw", 10)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(hash, "$v1$10$") {
		t.Fatalf("hash = %q", hash)
	}
	if !CompareFIPS("pw", hash) || CompareFIPS("other", hash) {
		t.Error("round trip failed")
	}
}

func TestHashFIPS_Rejections(t *testing.T) {
	cases := []struct {
		password string
		cost     int
		message  string
	}{
		{"", 10, "Invalid input, password must be a non-empty string"},
		{"pw", 9, "Invalid cost factor, must be between 10 and 20"},
		{"pw", 21, "Invalid cost factor, must be between 10 and 20"},
	}
	for _, tc := range cases {
		_, err := HashFIPS(tc.password, tc.cost)
		var appErr *errutil.Error
		if !errors.As(err, &appErr) || appErr.Name != "CryptographyError" || appErr.Message != tc.message {
			t.Errorf("HashFIPS(%q, %d) = %v, want %q", tc.password, tc.cost, err, tc.message)
		}
	}
}

func TestCompareFIPS_MalformedHashes(t *testing.T) {
	f := load(t)
	for _, hash := range []string{
		"", "plain", f.Bcrypt,
		"$v2$10$AAAA", "$v1$10", "$v1$abc$AAAA", "$v1$9$AAAA", "$v1$21$AAAA",
		"$v1$10$AAAA", "$v1$10$" + strings.Repeat("A", 40),
	} {
		if CompareFIPS(f.Password, hash) {
			t.Errorf("accepted %q", hash)
		}
	}
	if CompareFIPS("", f.FIPS) {
		t.Error("accepted an empty password")
	}
}

func TestModeDispatch(t *testing.T) {
	t.Cleanup(fips.ResetForTest)
	f := load(t)

	fips.SetForTest(false)
	hash, err := Hash(f.Password, 4)
	if err != nil || !strings.HasPrefix(hash, "$2b$") {
		t.Fatalf("normal mode: %q, %v", hash, err)
	}
	if ok, err := Compare(f.Password, f.Bcrypt); err != nil || !ok {
		t.Errorf("normal mode compare: %v, %v", ok, err)
	}

	fips.SetForTest(true)
	hash, err = Hash(f.Password, 10)
	if err != nil || !strings.HasPrefix(hash, "$v1$") {
		t.Fatalf("FIPS mode: %q, %v", hash, err)
	}
	if ok, err := Compare(f.Password, f.FIPS); err != nil || !ok {
		t.Errorf("FIPS mode compare: %v, %v", ok, err)
	}

	fips.ResetForTest()
	if _, err := Hash(f.Password, 10); err == nil {
		t.Error("hashed before the module was initialized")
	}
}
