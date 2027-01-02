package nodeutf8

import "testing"

// Expected strings come from Buffer.from(hex, "hex").toString("utf8") in Node 24.
func TestDecode_MatchesNodeBuffer(t *testing.T) {
	cases := map[string]string{
		"":                 "",
		"plain ✓":          "plain ✓",
		"\xff":             "\uFFFD",
		"\xff\xff":         "\uFFFD\uFFFD",
		"a\xffb":           "a\uFFFDb",
		"\xe2\x82":         "\uFFFD",
		"\xe2\x82A":        "\uFFFDA",
		"\xc0\xaf":         "\uFFFD\uFFFD",
		"\xed\xa0\x80":     "\uFFFD\uFFFD\uFFFD",
		"\xf0\x90\x80":     "\uFFFD",
		"\xf4\x90\x80\x80": "\uFFFD\uFFFD\uFFFD\uFFFD",
		"\x80":             "\uFFFD",
		"\xe2\x82\xac\xe2": "€\uFFFD",
		"\xef\xbb\xbfa":    "\uFEFFa",
		"\xf0\x9f\x98\x80": "😀",
		"\xf0\x9f\x98":     "\uFFFD",
		"\xc2":             "\uFFFD",
		"\xc2\xc2\xa9":     "\uFFFD©",
	}
	for input, want := range cases {
		if got := Decode([]byte(input)); got != want {
			t.Errorf("Decode(%x) = %q, want %q", input, got, want)
		}
	}
}
