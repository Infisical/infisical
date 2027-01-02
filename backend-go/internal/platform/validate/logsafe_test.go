package validate

import (
	"fmt"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const (
	nul  = "\x00"
	esc  = "\x1b"
	rlo  = "\u202e"
	zwsp = "\u200b"
	// A lone surrogate cannot exist in a Go string; its counterpart is a byte that is not UTF-8.
	invalidUTF8 = "\xed\xa0\x80"
)

func TestSanitizeLogText_StripsUnsafeCharacters(t *testing.T) {
	cases := []struct{ name, input, expected string }{
		{"null byte", "svc" + nul + "account", "svcaccount"},
		{"ansi colour", esc + "[31mroot" + esc + "[0m", "root"},
		{"ansi osc", esc + "]0;title\x07x", "x"},
		{"bidi override", "report" + rlo + "txt.exe", "reporttxt.exe"},
		{"zero width", "ad" + zwsp + "min", "admin"},
		{"c1 control", "a\u009bb", "ab"},
		{"ordinary text", "build-agent v1.2 (linux), ok", "build-agent v1.2 (linux), ok"},
		{"line feed and tab stay", "step one\n\nstep\ttwo", "step one\n\nstep\ttwo"},
		{"CRLF becomes LF", "one\r\ntwo", "one\ntwo"},
		{"lone CR becomes LF", "real value\rforged value", "real value\nforged value"},
		{"VT and FF become a space", "a\vb\fc", "a b c"},
		{"multiline value", esc + "[31mline one\nline" + zwsp + " two" + nul, "line one\nline two"},
		{"unterminated OSC keeps the rest", "ok " + esc + "] ticket INF-42 rest", "ok  ticket INF-42 rest"},
		{"line separator becomes LF", "one\u2028two", "one\ntwo"},
		{"paragraph separator becomes LF", "one\u2029two", "one\ntwo"},
		{"invalid UTF-8 is dropped, not replaced", "a" + invalidUTF8 + "b\xffc", "abc"},
		{"invalid UTF-8 with the rest of the set", "a" + invalidUTF8 + esc + "[31mb" + nul, "ab"},
		{"valid astral characters stay", "ok \U0001F680\xff", "ok \U0001F680"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.expected, SanitizeLogText(tc.input))
		})
	}
}

func TestContainsLogUnsafeCharacters(t *testing.T) {
	for _, unsafe := range []string{"a" + nul + "b", esc + "[31m", "x" + rlo + "y", "x" + zwsp + "y", "a\nb", "a" + invalidUTF8 + "b"} {
		assert.True(t, ContainsLogUnsafeCharacters(unsafe), "%q", unsafe)
	}
	assert.False(t, ContainsLogUnsafeCharacters("prod-db read, ticket INF-42"))
	assert.False(t, ContainsLogUnsafeCharacters("ok \U0001F680"))

	multiline := "line one\nline two\ttabbed"
	assert.True(t, ContainsLogUnsafeCharacters(multiline))
	assert.False(t, ContainsLogUnsafeCharactersMultiline(multiline))
	assert.False(t, ContainsLogUnsafeCharactersMultiline("one\r\ntwo"))

	for _, unsafe := range []string{"a" + nul + "b", esc + "[31m", "x" + rlo + "y", "x" + zwsp + "y", "a\xffb"} {
		assert.True(t, ContainsLogUnsafeCharactersMultiline(unsafe), "%q", unsafe)
	}

	for _, separator := range []string{"\u2028", "\u2029"} {
		assert.True(t, ContainsLogUnsafeCharacters("one"+separator+"two"))
		assert.False(t, ContainsLogUnsafeCharactersMultiline("one"+separator+"two"))
	}
}

func TestLogSafeText_KeepsJoinersAndVariationSelectors(t *testing.T) {
	for _, text := range []string{"\U0001F3F3\uFE0F\u200D\U0001F308", "\u0645\u06CC\u200C\u0634\u0648\u062F", "\U0001F3F3\uFE0F"} {
		assert.Equal(t, text, SanitizeLogText(text))
		assert.False(t, ContainsLogUnsafeCharacters(text))
	}
}

func TestLogSafeText_CatchesInvisibleFormatCharacters(t *testing.T) {
	invisible := map[string]rune{
		"arabic letter mark": 0x061c, "mongolian vowel separator": 0x180e, "word joiner": 0x2060,
		"interlinear annotation anchor": 0xfff9, "musical format control": 0x1d173, "tag character": 0xe0020,
		"soft hyphen": 0x00ad, "deprecated bidi format": 0x206a, "egyptian hieroglyph format control": 0x13430,
	}
	for name, code := range invisible {
		value := "a" + string(code) + "b"
		assert.True(t, ContainsLogUnsafeCharacters(value), name)
		assert.Equal(t, "ab", SanitizeLogText(value), name)
	}
}

func TestSanitizeLogPayload_ReturnsACleanPayloadAsIs(t *testing.T) {
	payload := map[string]any{"name": "deploy bot", "reason": "line one\nline two\tok", "tags": []any{"a", map[string]any{"b": 1.0}}, "ok": nil}

	sanitized := SanitizeLogPayload(payload).(map[string]any)

	sanitized["marker"] = true
	assert.Contains(t, payload, "marker", "a clean payload is not copied")
	assert.Equal(t, 42, SanitizeLogPayload(42))
	assert.Nil(t, SanitizeLogPayload(nil))
	assert.Equal(t, "ab", SanitizeLogPayload("a"+nul+"b"))
}

func TestSanitizeLogPayload_CopiesInsteadOfMutating(t *testing.T) {
	nested := map[string]any{"dirty": "a" + nul + "b"}
	payload := map[string]any{"clean": "x", "nested": nested}

	sanitized := SanitizeLogPayload(payload)

	assert.Equal(t, map[string]any{"clean": "x", "nested": map[string]any{"dirty": "ab"}}, sanitized)
	assert.Equal(t, "a"+nul+"b", nested["dirty"])
}

func TestSanitizeLogPayload_CleansNestedValuesKeysAndArrays(t *testing.T) {
	sanitized := SanitizeLogPayload(map[string]any{
		"na" + zwsp + "me": "svc" + nul + "acct",
		"nested":           map[string]any{"reason": esc + "[31mapproved", "count": 3.0, "flag": true, "missing": nil},
		"tags":             []any{"a" + rlo + "b", "clean"},
		"k" + invalidUTF8:  map[string]any{"claim": "v\xff"},
	})

	assert.Equal(t, map[string]any{
		"name":   "svcacct",
		"nested": map[string]any{"reason": "approved", "count": 3.0, "flag": true, "missing": nil},
		"tags":   []any{"ab", "clean"},
		"k":      map[string]any{"claim": "v"},
	}, sanitized)
}

func TestSanitizeLogPayload_PreservesDeepStructure(t *testing.T) {
	var deep any = map[string]any{"value": "a" + nul + "b", "keep": 7.0}
	for range 40 {
		deep = map[string]any{"nested": deep}
	}

	cursor := SanitizeLogPayload(deep).(map[string]any)
	for range 40 {
		cursor = cursor["nested"].(map[string]any)
	}

	assert.Equal(t, "ab", cursor["value"])
	assert.Equal(t, 7.0, cursor["keep"])
}

func TestSanitizeLogPayload_KeepsBothFieldsWhenKeysCollide(t *testing.T) {
	sanitized := SanitizeLogPayload(map[string]any{
		"email" + zwsp: "spoofed",
		"email":        "real",
		"ab" + zwsp:    1.0,
		"ab":           2.0,
		"ab~2":         3.0,
	})

	assert.Equal(t, map[string]any{"email": "real", "email~2": "spoofed", "ab": 2.0, "ab~2": 3.0, "ab~3": 1.0}, sanitized)
}

func TestSanitizeLogPayload_SuffixesThousandsOfLookAlikeKeysQuickly(t *testing.T) {
	const count = 20_000
	payload := map[string]any{"a": "real", "a~3": "taken"}
	for index := range count {
		// Each index in binary with two invisible characters, so every key is distinct.
		bits := strings.NewReplacer("1", zwsp, "0", "\u2060").Replace(strconv.FormatInt(int64(index), 2))
		payload["a"+bits] = index
	}

	started := time.Now()
	sanitized := SanitizeLogPayload(payload).(map[string]any)
	elapsed := time.Since(started)

	require.Len(t, sanitized, count+2)
	assert.Equal(t, "real", sanitized["a"])
	assert.Equal(t, "taken", sanitized["a~3"])
	assert.Contains(t, sanitized, "a~2")
	assert.Contains(t, sanitized, fmt.Sprintf("a~%d", count+2))
	assert.Less(t, elapsed, time.Second, "restarting the suffix search at 2 for every key is quadratic")
}
