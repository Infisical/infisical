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

// malformed.json records what the TypeScript implementation does with
// malformed encodings, truncated values and plaintext that is not UTF-8;
// gen_malformed.ts produces it.
//
//go:embed malformed.json
var rawMalformed []byte

// Load decodes one top-level section of vectors.json into dst.
func Load(t *testing.T, section string, dst any) {
	t.Helper()
	load(t, "vectors.json", raw, section, dst)
}

// LoadMalformed decodes one top-level section of malformed.json into dst.
func LoadMalformed(t *testing.T, section string, dst any) {
	t.Helper()
	load(t, "malformed.json", rawMalformed, section, dst)
}

func load(t *testing.T, file string, content []byte, section string, dst any) {
	t.Helper()
	var all map[string]json.RawMessage
	if err := json.Unmarshal(content, &all); err != nil {
		t.Fatalf("%s: %v", file, err)
	}
	data, ok := all[section]
	if !ok {
		t.Fatalf("%s has no section %q", file, section)
	}
	if err := json.Unmarshal(data, dst); err != nil {
		t.Fatalf("%s section %q: %v", file, section, err)
	}
}

// Outcome is what the TypeScript call did: returned Output, or threw Error.
// Output is a string or a boolean depending on the call.
type Outcome struct {
	OK     bool   `json:"ok"`
	Output any    `json:"output"`
	Error  string `json:"error"`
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
