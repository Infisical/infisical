package models

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

func densityErr(text string) error { return AssertEngineDocumentDensity([]byte(text), "plan") }

// Containers allowed in a document of n bytes: 65,536 plus one per 16 bytes, so a document of only '[' passes up to
// the n where n > 65,536 + n/16 first holds.
const largestPassingAllBrackets = 69_905

func TestAssertEngineDocumentDensity(t *testing.T) {
	var changes []map[string]any
	for i := range 5000 {
		changes = append(changes, map[string]any{"address": fmt.Sprintf("aws_s3_bucket.bucket[%d]", i), "type": "aws_s3_bucket",
			"change": map[string]any{"actions": []string{"create"}, "before": nil,
				"after": map[string]any{"bucket": fmt.Sprintf("bucket-%d", i), "tags": map[string]any{"team": "infra"}}}})
	}
	plan, _ := json.Marshal(map[string]any{"format_version": "1.2", "resource_changes": changes})
	escapedString, _ := json.Marshal(map[string]any{"value": `\"` + strings.Repeat("[", 500_000)})
	quotedString, _ := json.Marshal(map[string]any{"value": `"` + strings.Repeat("[", 500_000) + `"`})
	emptyObjects, _ := json.Marshal(make([]struct{}, 200_000))
	padded := make([]string, 150_000)
	for i := range padded {
		padded[i] = "[ 0 , 0 , 0 , 0 ]"
	}

	accepted := map[string]string{
		"a real plan":                        string(plan),
		"empty":                              "",
		"a string":                           `"just a string"`,
		"a number":                           "12345",
		"the fixed allowance":                strings.Repeat("[", 65_536),
		"right at the allowance":             strings.Repeat("[", largestPassingAllBrackets),
		"a larger document":                  "[" + strings.Join(padded, ",") + "]",
		"brackets inside strings":            `{"value":"` + strings.Repeat("[{", 500_000) + `"}`,
		"an escaped quote":                   string(escapedString),
		"quotes around brackets":             string(quotedString),
		"everything after an unclosed quote": `"` + strings.Repeat("[", 100_000),
	}
	for name, text := range accepted {
		if err := densityErr(text); err != nil {
			t.Errorf("%s refused: %v", name, err)
		}
	}
	refused := map[string]string{
		"right past the allowance":        strings.Repeat("[", largestPassingAllBrackets+1),
		"objects and arrays":              strings.Repeat("{[", 50_000),
		"objects":                         strings.Repeat("{", 100_000),
		"nested empty containers":         string(emptyObjects),
		"after a quote after a backslash": `["a\\",` + strings.Repeat("[", 100_000),
		"after a string closes":           `"` + strings.Repeat("x", 10) + `"` + strings.Repeat("[", 100_000),
	}
	for name, text := range refused {
		if err := densityErr(text); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	err := AssertEngineDocumentDensity([]byte(strings.Repeat("[", 100_000)), "state")
	wantErr(t, err, "The state holds far more objects and arrays than a Terraform or OpenTofu state of its size, so it was refused")
}

func wantContains(t *testing.T, got []string, want ...string) {
	t.Helper()
	for _, w := range want {
		if !slices.Contains(got, w) {
			t.Errorf("%q does not contain %q", got, w)
		}
	}
}

func TestSensitiveStringsOf(t *testing.T) {
	if got := SensitiveStringsOf("hunter22", false); !slices.Equal(got, []string{"hunter22"}) {
		t.Errorf("plain = %q", got)
	}
	if got := SensitiveStringsOf("abc", false); len(got) != 0 {
		t.Errorf("too short = %q", got)
	}
	pem := "-----BEGIN KEY-----\nMIIEsecretbody\n-----END KEY-----"
	if got := SensitiveStringsOf(pem, false); !slices.Equal(got, []string{pem}) {
		t.Errorf("multi-line = %q", got)
	}
	wantContains(t, SensitiveStringsOf("<<EOT\nsecret-canary\nEOT", true), "secret-canary\n", "secret-canary")
	wantContains(t, SensitiveStringsOf("<<-EOT\n    first-line\n      second-line\n    EOT\n", true),
		"first-line\n  second-line\n", "first-line\n  second-line")
	wantContains(t, SensitiveStringsOf("<<-EOT\n\u00a0secret-canary\n  second-line\nEOT", true), "secret-canary\n second-line\n")
	wantContains(t, SensitiveStringsOf("{\n  a = <<EOT\n\"\\\nEOT\n  b = \"secret-canary\"\n}", true), "secret-canary")
	wantContains(t, SensitiveStringsOf("{\n  a = <<EOT\nsay \"hi\nEOT\n  b = \"secret-canary\"\n}", true), "secret-canary")
	wantContains(t, SensitiveStringsOf("{\r\n  a = <<A\r\nalpha-one\r\nA\r\n  b = <<B\r\nbravo-two\r\nB\r\n}", true),
		"alpha-one\n", "bravo-two\n")
	wantContains(t, SensitiveStringsOf("<<EOT\npa$${ss}%%{w}\nEOT", true), "pa${ss}%{w}\n")
	wantContains(t, SensitiveStringsOf(`["caf\u00e9-key", "emoji\U0001F600x", "a$${b}c", "tab\there"]`, true),
		"café-key", "emoji😀x", "a${b}c", "tab\there")
	wantContains(t, SensitiveStringsOf(`["bad\qescape"]`, true), `bad\qescape`)
	if got := SensitiveStringsOf("<<EOT\nsecret-canary\nEOT", false); slices.Contains(got, "secret-canary\n") {
		t.Error("a non-HCL value was decoded")
	}
}

func TestSensitiveStringsOf_StaysLinear(t *testing.T) {
	const size = 256 * 1024
	for name, value := range map[string]string{
		"heredocs that never close": strings.Repeat("<<E\n", size/4),
		"a quote that never closes": strings.Repeat(`"\`, size/2),
		"one long heredoc":          "<<-E\n" + strings.Repeat("  x\n", size/4) + "E\n",
		"many short heredocs":       strings.Repeat("<<E\nsecret\nE\n", size/13),
	} {
		started := time.Now()
		SensitiveStringsOf(value, true)
		if d := time.Since(started); d > time.Second {
			t.Errorf("%s took %s", name, d)
		}
	}
}

func TestHeredocVariableIsMaskedInPlanReview(t *testing.T) {
	secrets := SensitiveStringsOf("<<EOT\nsecret-canary\nEOT", true)
	slices.SortStableFunc(secrets, func(a, b string) int { return len(b) - len(a) })
	doc, err := ParsePlanDocument([]byte(`{"format_version":"1.2","resource_changes":[{"address":"terraform_data.input",
		"type":"terraform_data","change":{"actions":["create"],"before":null,"after":{"input":"secret-canary\n"}}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if review := doc.Review(secrets).Serialize(); strings.Contains(string(review), "secret-canary") {
		t.Fatalf("review leaks the secret: %s", review)
	}
}

const testMask = "(sensitive)"

func TestMaskSecretsInText(t *testing.T) {
	R := testMask
	for _, tc := range []struct {
		text    string
		secrets []string
		want    string
	}{
		{"a=hunter22 b=hunter22 c=s3cret", []string{"hunter22", "s3cret"}, "a=" + R + " b=" + R + " c=" + R},
		{"nothing here", []string{"hunter22"}, "nothing here"},
		{"nothing here", nil, "nothing here"},
		{"", []string{"hunter22"}, ""},
		{"key=abcdefgh", []string{"abcd", "abcdefgh"}, "key=" + R},
		{"key=abcdefgh", []string{"abcdefgh", "abcd"}, "key=" + R},
		{"token=abcdef", []string{"abcd", "cdef"}, "token=" + R},
		{"token=abcdef", []string{"cdef", "abcd"}, "token=" + R},
		{"xaaaaay", []string{"aaaa"}, "x" + R + "y"},
		{"hunter22hunter22", []string{"hunter22"}, R + R},
		{"value=sensitive", []string{"sensitive", "(sens"}, "value=" + R},
		{"abc", []string{""}, "abc"},
		{"abc hunter22", []string{"", "hunter22"}, "abc " + R},
		{"HUNTER22", []string{"hunter22"}, "HUNTER22"},
		{"p=a.*b$1 q=aXXb", []string{"a.*b$1"}, "p=" + R + " q=aXXb"},
	} {
		if got := MaskSecretsInText(tc.text, tc.secrets, R); got != tc.want {
			t.Errorf("mask(%q, %q) = %q, want %q", tc.text, tc.secrets, got, tc.want)
		}
	}
}

func bruteForceMask(text string, secrets []string) string {
	var ranges [][2]int
	for _, s := range secrets {
		for at := 0; at+len(s) <= len(text); at++ {
			if strings.HasPrefix(text[at:], s) {
				ranges = append(ranges, [2]int{at, at + len(s)})
			}
		}
	}
	slices.SortStableFunc(ranges, func(a, b [2]int) int { return a[0] - b[0] })
	var out strings.Builder
	cursor := 0
	var open *[2]int
	for _, r := range append(ranges, [2]int{1 << 30, 1 << 30}) {
		if open != nil && r[0] < open[1] {
			open[1] = max(open[1], r[1])
			continue
		}
		if open != nil {
			out.WriteString(text[cursor:open[0]] + testMask)
			cursor = open[1]
		}
		o := r
		open = &o
	}
	return out.String() + text[cursor:]
}

func TestMaskSecretsInText_MatchesBruteForce(t *testing.T) {
	seed := 7
	random := func(limit int) int {
		seed = (seed*1103515245 + 12345) % 2147483648
		return seed % limit
	}
	word := func(n int) string {
		b := make([]byte, n)
		for i := range b {
			b[i] = "ab"[random(2)]
		}
		return string(b)
	}
	for range 2000 {
		text := word(1 + random(24))
		secrets := []string{word(1 + random(5)), word(1 + random(5))}
		if got, want := MaskSecretsInText(text, secrets, testMask), bruteForceMask(text, secrets); got != want {
			t.Fatalf("mask(%q, %q) = %q, want %q", text, secrets, got, want)
		}
	}
}

func TestMaskSecretsInText_StaysLinear(t *testing.T) {
	for name, tc := range map[string][2]string{
		"a run of one character":         {strings.Repeat("a", 256*1024), strings.Repeat("a", 512*1024)},
		"a repeated pair":                {strings.Repeat("ab", 128*1024), strings.Repeat("ab", 256*1024)},
		"a near match at every position": {strings.Repeat("a", 256*1024-1) + "b", strings.Repeat("a", 512*1024) + "b"},
	} {
		started := time.Now()
		masked := MaskSecretsInText(tc[1], []string{tc[0]}, testMask)
		if d := time.Since(started); d > time.Second {
			t.Errorf("%s took %s", name, d)
		}
		if !strings.HasPrefix(masked, testMask) && !strings.HasSuffix(masked, testMask) {
			t.Errorf("%s not masked", name)
		}
	}
}

func TestEscapedTextMasker(t *testing.T) {
	R := testMask
	if got := NewEscapedTextMasker(nil, R)("hunter22"); got != "hunter22" {
		t.Errorf("no secrets = %q", got)
	}
	if got := NewEscapedTextMasker([]string{"hunter22"}, R)(`aws_x.y["hunter22"]`); got != `aws_x.y["`+R+`"]` {
		t.Errorf("plain = %q", got)
	}
	secret := "pa\"ss\\wo\nrd"
	mask := NewEscapedTextMasker([]string{secret}, R)
	doc := NewJSONObject()
	doc.Set("password", secret)
	if got := mask(string(StringifyJSON(doc))); got != `{"password":"`+R+`"}` {
		t.Errorf("escaped = %q", got)
	}
	if got := mask(secret); got != R {
		t.Errorf("raw = %q", got)
	}
	control := "tab\there\u0001"
	if got := NewEscapedTextMasker([]string{control}, R)(string(StringifyJSON(control))); got != `"`+R+`"` {
		t.Errorf("\\u escape = %q", got)
	}
	if got := NewEscapedTextMasker([]string{"abcd", "abcdefgh"}, R)("x=abcdefgh"); got != "x="+R {
		t.Errorf("longer first = %q", got)
	}
}

func maskJSON(t *testing.T, doc string, secrets ...string) string {
	t.Helper()
	v, err := ParseJSON([]byte(doc))
	if err != nil {
		t.Fatal(err)
	}
	return string(StringifyJSON(MaskSecretsInValue(v, secrets, testMask)))
}

func TestMaskSecretsInValue(t *testing.T) {
	R := testMask
	for _, tc := range []struct {
		doc     string
		secrets []string
		want    string
	}{
		{`"pw=hunter22"`, []string{"hunter22"}, `"pw=` + R + `"`},
		{`{"key":"-----BEGIN-----\nabcd\n-----END-----"}`, []string{"-----BEGIN-----\nabcd\n-----END-----"}, `{"key":"` + R + `"}`},
		{`991234`, []string{"1234"}, `"` + R + `"`},
		{`5678`, []string{"1234"}, `5678`},
		{`12.345`, []string{"2.34"}, `"` + R + `"`},
		{`true`, []string{"true"}, `true`},
		{`null`, []string{"null"}, `null`},
		{`{"a":[{"b":["x hunter22",1]}],"c":{"d":"hunter22"}}`, []string{"hunter22"},
			`{"a":[{"b":["x ` + R + `",1]}],"c":{"d":"` + R + `"}}`},
		{`{"hunter22":"value","other":"x"}`, []string{"hunter22"}, `{"` + R + `":"value","other":"x"}`},
		{`{"a-hunter22":1,"a-s3cret1":2}`, []string{"hunter22", "s3cret1"}, `{"a-` + R + `":1,"a-` + R + ` (2)":2}`},
		{`{"hunter22":"a","` + R + `":"b"}`, []string{"hunter22"}, `{"` + R + `":"a","` + R + ` (2)":"b"}`},
		{`{"` + R + `":"b","hunter22":"a"}`, []string{"hunter22"}, `{"` + R + `":"b","` + R + ` (2)":"a"}`},
		{`{"__proto__":{"polluted":"hunter22"},"a":1}`, []string{"hunter22"}, `{"__proto__":{"polluted":"` + R + `"},"a":1}`},
	} {
		if got := maskJSON(t, tc.doc, tc.secrets...); got != tc.want {
			t.Errorf("mask(%s) = %s, want %s", tc.doc, got, tc.want)
		}
	}

	masked := maskJSON(t, `{"hunter22":1,"s3cret11":2,"`+R+` (2)":3}`, "hunter22", "s3cret11")
	parsed, _ := ParseJSON([]byte(masked))
	if obj := parsed.(*JSONObject); obj.Len() != 3 {
		t.Errorf("a renamed key overwrote another: %s", masked)
	}

	original := `{"hunter22":["hunter22"],"nested":{"key":"hunter22"}}`
	v, _ := ParseJSON([]byte(original))
	MaskSecretsInValue(v, []string{"hunter22"}, R)
	if got := string(StringifyJSON(v)); got != original {
		t.Errorf("the input changed: %s", got)
	}
}

func TestMaskSecretsInValue_StaysLinearOnCollidingKeys(t *testing.T) {
	obj := NewJSONObject()
	for i := range 8192 {
		key := strings.NewReplacer("0", "aaaa-", "1", "bbbb-").Replace(fmt.Sprintf("%013b", i))
		obj.Set(key, float64(i))
	}
	started := time.Now()
	masked := MaskSecretsInValue(obj, []string{"aaaa", "bbbb"}, testMask).(*JSONObject)
	if d := time.Since(started); d > time.Second {
		t.Errorf("took %s", d)
	}
	if masked.Len() != 8192 {
		t.Errorf("kept %d entries", masked.Len())
	}
}
