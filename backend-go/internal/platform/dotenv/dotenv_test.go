package dotenv

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func one(key, value string) []Entry { return []Entry{{Key: key, Value: value}} }

func TestSerialize_Values(t *testing.T) {
	cases := []struct {
		name     string
		entries  []Entry
		expected string
	}{
		{"simple key-value pairs", []Entry{{"FOO", "bar"}, {"BAZ", "qux"}}, "FOO=bar\nBAZ=qux"},
		{"plain values stay unquoted", one("KEY", "simple"), "KEY=simple"},
		{"newlines are quoted", one("KEY", "line1\nline2"), `KEY="line1\nline2"`},
		{"carriage returns are quoted", one("KEY", "a\rb"), `KEY="a\rb"`},
		{"backslashes are escaped", one("KEY", `path\to\file`), `KEY="path\\to\\file"`},
		{"double quotes are escaped", one("KEY", `say "hello"`), `KEY="say \"hello\""`},
		{"empty value", one("KEY", ""), "KEY="},
		{"empty list", nil, ""},
		{"keys with spaces", one("MY KEY", "val"), "MY KEY=val"},
		{"keys starting with a digit", one("1KEY", "val"), "1KEY=val"},
		{"hyphenated keys", one("my-secret", "val"), "my-secret=val"},
		{"underscores and dots in keys", one("MY_KEY.sub", "val"), "MY_KEY.sub=val"},
		{"hash is quoted so it is not read as a comment", one("KEY", "foo#bar"), `KEY="foo#bar"`},
		{"equals sign is quoted", one("KEY", "a=b"), `KEY="a=b"`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Serialize(tc.entries)
			require.NoError(t, err)
			assert.Equal(t, tc.expected, got)
		})
	}
}

func TestSerialize_RejectsKeysThatWouldAddVariables(t *testing.T) {
	for _, key := range []string{"K=V", "K\nV", "K\rV", ""} {
		got, err := Serialize([]Entry{{"GOOD", "1"}, {key, "val"}})
		assert.ErrorContains(t, err, "Invalid environment variable name", key)
		assert.Empty(t, got, "nothing is emitted when one key is invalid")
	}
}

func TestParse_Lines(t *testing.T) {
	cases := []struct {
		name     string
		content  string
		expected map[string]string
	}{
		{"simple key-value pairs", "FOO=bar\nBAZ=qux", map[string]string{"FOO": "bar", "BAZ": "qux"}},
		{"quoted newline", `KEY="line1\nline2"`, map[string]string{"KEY": "line1\nline2"}},
		{"quoted backslashes", `KEY="path\\to\\file"`, map[string]string{"KEY": `path\to\file`}},
		{"quoted double quotes", `KEY="say \"hello\""`, map[string]string{"KEY": `say "hello"`}},
		{"quoted carriage return", `KEY="a\rb"`, map[string]string{"KEY": "a\rb"}},
		{"empty lines and comments", "# comment\n\nKEY=val\n  \n# another", map[string]string{"KEY": "val"}},
		{"unquoted equals", "KEY=a=b=c", map[string]string{"KEY": "a=b=c"}},
		{"quoted equals", `KEY="a=b=c"`, map[string]string{"KEY": "a=b=c"}},
		{"quoted hash", `KEY="foo#bar"`, map[string]string{"KEY": "foo#bar"}},
		{"empty value", "KEY=", map[string]string{"KEY": ""}},
		{"empty input", "", map[string]string{}},
		{"unquoted value with spaces", "KEY=hello world", map[string]string{"KEY": "hello world"}},
		{"quoted whitespace is kept", `KEY=" spaced "`, map[string]string{"KEY": " spaced "}},
		{"unquoted whitespace is kept", "KEY= spaced ", map[string]string{"KEY": " spaced "}},
		{"line without equals is skipped", "JUSTAKEY\nKEY=val", map[string]string{"KEY": "val"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.expected, ParseMap(tc.content))
		})
	}
}

func TestParse_KeepsFileOrderAndLastValue(t *testing.T) {
	assert.Equal(t,
		[]Entry{{"B", "3"}, {"A", "2"}},
		Parse("B=1\nA=2\nB=3"))
}

func TestSerializeThenParse_RoundTrips(t *testing.T) {
	cases := [][]Entry{
		one("SIMPLE", "value"),
		one("NEWLINE", "line1\nline2\nline3"),
		one("CRLF", "a\r\nb"),
		one("QUOTES", `say "hello"`),
		one("BACKSLASH", `C:\Users\test`),
		one("MIXED", "val with \"quotes\" and\nnewlines and \\backslash"),
		one("HASH", "foo#bar#baz"),
		one("EQUALS", "a=b=c"),
		one("HASH_EQUALS_BACKSLASH", `path\to#file=value`),
		one("EMPTY", ""),
		{{"A", "1"}, {"B", "2"}, {"C", "3"}},
		one("my-secret", "hyphenated"),
		one("2FA_KEY", "digit-start"),
		one("LEADING_SPACE", " hello"),
		one("TRAILING_SPACE", "hello "),
		one("BOTH_SPACES", " hello "),
		one("TAB_PADDED", "\tvalue\t"),
	}
	for _, entries := range cases {
		serialized, err := Serialize(entries)
		require.NoError(t, err)
		assert.Equal(t, entries, Parse(serialized), serialized)
	}
}

func TestSerializeThenParse_NewlineInjectionIsNeutralized(t *testing.T) {
	malicious := one("LEGIT", "original\nOTHER_KEY=attacker-value")

	serialized, err := Serialize(malicious)

	require.NoError(t, err)
	assert.Equal(t, malicious, Parse(serialized))
}
