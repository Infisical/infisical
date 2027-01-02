package blindindex

import (
	"encoding/base64"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/b64"
	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
	"github.com/infisical/api/internal/platform/crypto/rootkey"
	"github.com/infisical/api/internal/platform/crypto/symmetric"
)

type legacyRow struct {
	symmetric.Encrypted
	Index string
}

type fixture struct {
	KmsDataKey string
	DerivedKey string
	Value      string
	Index      string
	Legacy     struct {
		SecretName        string
		RootEncryptionKey string
		EncryptionKey     string
		Base64            legacyRow
		UTF8              legacyRow `json:"utf8"`
	}
}

func load(t *testing.T) fixture {
	var f fixture
	vectors.Load(t, "blindIndex", &f)
	return f
}

func TestSecretValue_MatchesTypeScript(t *testing.T) {
	f := load(t)
	dataKey := vectors.B64(t, f.KmsDataKey)

	key, err := DeriveSecretValueKey(dataKey)
	if err != nil {
		t.Fatal(err)
	}
	if got := base64.StdEncoding.EncodeToString(key); got != f.DerivedKey {
		t.Fatalf("derived key %q, want %q", got, f.DerivedKey)
	}
	if got := SecretValue(f.Value, key); got != f.Index {
		t.Errorf("index %q, want %q", got, f.Index)
	}

	indexer := NewSecretValueIndexer(dataKey)
	for range 2 {
		got, err := indexer.Index(f.Value)
		if err != nil || got != f.Index {
			t.Errorf("indexer: %q, %v", got, err)
		}
	}
	if other, _ := indexer.Index(f.Value + "x"); other == f.Index {
		t.Error("different values share an index")
	}
}

func TestLegacySecretName_MatchesTypeScript(t *testing.T) {
	f := load(t)
	keys := rootkey.Keys{RootEncryptionKey: f.Legacy.RootEncryptionKey, EncryptionKey: f.Legacy.EncryptionKey}

	for encoding, row := range map[string]legacyRow{rootkey.EncodingBase64: f.Legacy.Base64, rootkey.EncodingUTF8: f.Legacy.UTF8} {
		got, err := LegacySecretName(LegacySecretNameInput{
			SecretName: f.Legacy.SecretName, KeyEncoding: encoding, Salt: row.Encrypted, Candidates: []rootkey.Keys{keys},
		})
		if err != nil || got != row.Index {
			t.Errorf("%s: %q, %v; want %q", encoding, got, err, row.Index)
		}
	}
}

func TestLegacySecretName_TriesEveryCandidate(t *testing.T) {
	f := load(t)
	wrong := rootkey.Keys{RootEncryptionKey: b64.Encode(make([]byte, 32))}
	right := rootkey.Keys{RootEncryptionKey: f.Legacy.RootEncryptionKey}

	got, err := LegacySecretName(LegacySecretNameInput{
		SecretName: f.Legacy.SecretName, KeyEncoding: rootkey.EncodingBase64, Salt: f.Legacy.Base64.Encrypted,
		Candidates: []rootkey.Keys{wrong, right},
	})
	if err != nil || got != f.Legacy.Base64.Index {
		t.Fatalf("got %q, %v", got, err)
	}
}

func TestLegacySecretName_Rejections(t *testing.T) {
	f := load(t)
	salt := f.Legacy.Base64.Encrypted
	cases := []struct {
		name       string
		encoding   string
		candidates []rootkey.Keys
		message    string
	}{
		{"no candidates", rootkey.EncodingBase64, nil, "Missing secret blind index key"},
		{"only empty candidates", rootkey.EncodingBase64, []rootkey.Keys{{}}, "Missing secret blind index key"},
		{"key of the other encoding", rootkey.EncodingBase64, []rootkey.Keys{{EncryptionKey: f.Legacy.EncryptionKey}}, "Missing secret blind index key"},
		{"wrong key", rootkey.EncodingBase64, []rootkey.Keys{{RootEncryptionKey: b64.Encode(make([]byte, 32))}}, "No configured encryption key decrypts this secret blind index"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := LegacySecretName(LegacySecretNameInput{SecretName: "A", KeyEncoding: tc.encoding, Salt: salt, Candidates: tc.candidates})
			if err == nil || err.Error() != tc.message {
				t.Fatalf("err = %v, want %q", err, tc.message)
			}
		})
	}
}
