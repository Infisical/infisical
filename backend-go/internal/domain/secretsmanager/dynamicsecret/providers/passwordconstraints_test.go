package providers

import (
	"regexp"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/errutil"
)

func intp(n int) *int       { return &n }
func strp(s string) *string { return &s }

func TestMergePasswordConstraintsTakesTheStrictestLengths(t *testing.T) {
	merged := MergePasswordConstraints([]PasswordConstraints{
		{MinLength: intp(10), MaxLength: intp(40), RequiredPrefix: strp("a")},
		{MinLength: intp(20), MaxLength: intp(50), RequiredSuffix: strp("z")},
	})
	require.Equal(t, 20, *merged.MinLength)
	require.Equal(t, 40, *merged.MaxLength)
	require.Equal(t, "a", *merged.RequiredPrefix)
	require.Equal(t, "z", *merged.RequiredSuffix)
	require.Nil(t, merged.RegexPattern)
}

func TestGeneratePasswordWithConstraintsLengthWindow(t *testing.T) {
	for range 50 {
		pw, err := generatePasswordWithConstraints(PasswordConstraints{MinLength: intp(20), MaxLength: intp(24), RequiredPrefix: strp("pre-"), RequiredSuffix: strp("!")})
		require.NoError(t, err)
		require.True(t, strings.HasPrefix(pw, "pre-") && strings.HasSuffix(pw, "!"), pw)
		require.GreaterOrEqual(t, len(pw), 20)
		require.LessOrEqual(t, len(pw), 24)
	}
	pw, err := generatePasswordWithConstraints(PasswordConstraints{})
	require.NoError(t, err)
	require.GreaterOrEqual(t, len(pw), defaultConstrainedMinLength)
	require.LessOrEqual(t, len(pw), defaultConstrainedMaxLength)
}

func TestGeneratePasswordWithConstraintsFromRegex(t *testing.T) {
	patterns := []string{`^[A-Z]{4}-\d{6}$`, `(ab|cd)x+[^\s]{3}`, `[a-z0-9]{32}`, `.{8}`}
	for _, pattern := range patterns {
		for range 20 {
			pw, err := generatePasswordWithConstraints(PasswordConstraints{RegexPattern: strp(pattern), MinLength: intp(100)})
			if err != nil {
				// `.` and `[^\s]` may draw characters outside the safe alphabet, which TS rejects the same way.
				require.Contains(t, err.Error(), "outside the allowed alphabet")
				continue
			}
			require.Regexp(t, regexp.MustCompile(`^(?:`+pattern+`)$`), pw)
		}
	}
}

func TestGeneratePasswordWithConstraintsRejections(t *testing.T) {
	cases := map[string]struct {
		constraints PasswordConstraints
		message     string
	}{
		"max below default min": {PasswordConstraints{MaxLength: intp(8)}, "Secret validation rule sets a maximum length of 8, below the 16 character minimum used when no minimum is set. Set a minimum length as well."},
		"min above max":         {PasswordConstraints{MinLength: intp(30), MaxLength: intp(20)}, "Secret validation rule has a minimum length (30) above its maximum length (20)"},
		"too long":              {PasswordConstraints{MinLength: intp(3000)}, "Secret validation rule length constraints exceed the maximum allowed (2048 characters)"},
		"affixes too long":      {PasswordConstraints{MinLength: intp(4), MaxLength: intp(5), RequiredPrefix: strp("abcd"), RequiredSuffix: strp("ef")}, "Secret validation rule requires a prefix and suffix longer than its maximum length (5 characters)"},
		"invalid regex":         {PasswordConstraints{RegexPattern: strp("(")}, "Secret validation rule contains an invalid regex pattern: ("},
		"unsafe prefix":         {PasswordConstraints{RequiredPrefix: strp("a b")}, "Secret validation rule produced a value containing characters outside the allowed alphabet (A-Z, a-z, 0-9, and -_.~!*). Adjust the rule's regex pattern, required prefix, and required suffix to use only safe characters."},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := generatePasswordWithConstraints(tc.constraints)
			var e *errutil.Error
			require.ErrorAs(t, err, &e)
			require.Equal(t, 400, e.Status)
			require.Equal(t, tc.message, e.Message)
		})
	}
}
