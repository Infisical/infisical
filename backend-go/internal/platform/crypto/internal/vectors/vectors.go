// Package vectors exposes the cross-language test vectors in vectors.json,
// which gen_vectors.ts produces by running the TypeScript implementation.
package vectors

import (
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"testing"
)

//go:embed vectors.json
var raw []byte

// Load decodes one top-level section of vectors.json into dst.
func Load(t *testing.T, section string, dst any) {
	t.Helper()
	var all map[string]json.RawMessage
	if err := json.Unmarshal(raw, &all); err != nil {
		t.Fatalf("vectors.json: %v", err)
	}
	data, ok := all[section]
	if !ok {
		t.Fatalf("vectors.json has no section %q", section)
	}
	if err := json.Unmarshal(data, dst); err != nil {
		t.Fatalf("vectors.json section %q: %v", section, err)
	}
}

// B64 decodes a base64 fixture.
func B64(t *testing.T, s string) []byte {
	t.Helper()
	decoded, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		t.Fatalf("fixture is not base64: %v", err)
	}
	return decoded
}
