package hashing

import (
	"encoding/json"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

type fixture struct {
	MD5Hex    string `json:"md5Hex"`
	MD5Base64 string `json:"md5Base64"`
	Hashtext  []struct {
		Text string
		Hash int32
		Lock int64
	}
	CacheKeyBuffer string
	CacheKeyJSON   string `json:"cacheKeyJson"`
	CacheKeyData   string
}

func load(t *testing.T) fixture {
	var f fixture
	vectors.Load(t, "hashing", &f)
	return f
}

func TestMD5(t *testing.T) {
	t.Cleanup(fips.ResetForTest)
	f := load(t)

	fips.SetForTest(false)
	if got, err := MD5("hello world", DigestHex); err != nil || got != f.MD5Hex {
		t.Errorf("hex: %q, %v", got, err)
	}
	if got, err := MD5("hello world", DigestBase64); err != nil || got != f.MD5Base64 {
		t.Errorf("base64: %q, %v", got, err)
	}

	fips.SetForTest(true)
	if _, err := MD5("hello world", DigestHex); err == nil || err.Error() != "MD5 is not supported in FIPS mode of operation" {
		t.Errorf("FIPS mode: %v", err)
	}
}

func TestHashText_MatchesTypeScript(t *testing.T) {
	f := load(t)
	if len(f.Hashtext) == 0 {
		t.Fatal("no vectors")
	}
	for _, tc := range f.Hashtext {
		if got := HashText(tc.Text); got != tc.Hash {
			t.Errorf("HashText(%q) = %d, want %d", tc.Text, got, tc.Hash)
		}
		if got := PgAdvisoryLockHashText(tc.Text); got != tc.Lock {
			t.Errorf("PgAdvisoryLockHashText(%q) = %d, want %d", tc.Text, got, tc.Lock)
		}
	}
}

func TestCacheKeys_MatchTypeScript(t *testing.T) {
	f := load(t)
	if got := CacheKeyFromBytes([]byte("hello world")); got != f.CacheKeyBuffer {
		t.Errorf("bytes: %q, want %q", got, f.CacheKeyBuffer)
	}
	if got := CacheKeyFromJSON(json.RawMessage(f.CacheKeyJSON)); got != f.CacheKeyData {
		t.Errorf("json: %q, want %q", got, f.CacheKeyData)
	}
}
