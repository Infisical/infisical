package providers

import (
	"crypto/rand"
	"math/big"
	"regexp"
	"regexp/syntax"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// PasswordConstraints shape a generated password. They come from the secret validation rules covering
// the dynamic secret; every field is optional.
type PasswordConstraints struct {
	MinLength      *int
	MaxLength      *int
	RegexPattern   *string
	RequiredPrefix *string
	RequiredSuffix *string
}

// MergePasswordConstraints combines the constraints of every rule covering one generated password: lengths
// take the strictest bound, the other fields come from the last rule that sets them. Saving a rule that
// sets the same field as another over the same scope is rejected, so at most one rule sets each of those.
func MergePasswordConstraints(sets []PasswordConstraints) PasswordConstraints {
	var merged PasswordConstraints
	for _, c := range sets {
		if c.MinLength != nil && (merged.MinLength == nil || *c.MinLength > *merged.MinLength) {
			merged.MinLength = c.MinLength
		}
		if c.MaxLength != nil && (merged.MaxLength == nil || *c.MaxLength < *merged.MaxLength) {
			merged.MaxLength = c.MaxLength
		}
		if c.RegexPattern != nil {
			merged.RegexPattern = c.RegexPattern
		}
		if c.RequiredPrefix != nil {
			merged.RequiredPrefix = c.RequiredPrefix
		}
		if c.RequiredSuffix != nil {
			merged.RequiredSuffix = c.RequiredSuffix
		}
	}
	return merged
}

const (
	defaultConstrainedMinLength = 16
	defaultConstrainedMaxLength = 64
	maxGeneratedPasswordLength  = 2048
	constrainedCharPool         = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~!*"
	// regexUnboundedRepeat is how many extra repetitions an unbounded quantifier may produce (RandExp's max).
	regexUnboundedRepeat = 100
	// printableLow and printableHigh bound what `.` and negated classes produce (RandExp's default range).
	printableLow  = 32
	printableHigh = 126
)

var safePasswordAlphabet = regexp.MustCompile(`^[A-Za-z0-9\-_.~!*]+$`)

// generatePasswordWithConstraints mirrors the frontend password generator: a regex pattern generates the
// middle segment and overrides the length bounds; otherwise the middle is a random fill within them.
// The prefix and suffix always wrap the middle.
func generatePasswordWithConstraints(c PasswordConstraints) (string, error) {
	prefix, suffix := deref(c.RequiredPrefix), deref(c.RequiredSuffix)
	var middle string
	if c.RegexPattern != nil && *c.RegexPattern != "" {
		pattern := *c.RegexPattern
		re, err := syntax.Parse(pattern, syntax.Perl)
		if err != nil {
			return "", errutil.BadRequest("Secret validation rule contains an invalid regex pattern: %s", pattern)
		}
		var b strings.Builder
		if err := generateFromRegex(&b, re); err != nil {
			return "", errutil.BadRequest("Could not generate a value from regex pattern: %s", pattern)
		}
		middle = b.String()
	} else {
		minLen := defaultConstrainedMinLength
		if c.MinLength != nil {
			minLen = *c.MinLength
		}
		maxLen := max(defaultConstrainedMaxLength, minLen)
		if c.MaxLength != nil {
			maxLen = *c.MaxLength
		}
		if minLen > maxLen {
			if c.MinLength == nil {
				return "", errutil.BadRequest("Secret validation rule sets a maximum length of %d, below the %d character minimum used when no minimum is set. Set a minimum length as well.", maxLen, defaultConstrainedMinLength)
			}
			return "", errutil.BadRequest("Secret validation rule has a minimum length (%d) above its maximum length (%d)", minLen, maxLen)
		}
		if maxLen > maxGeneratedPasswordLength {
			return "", errutil.BadRequest("Secret validation rule length constraints exceed the maximum allowed (%d characters)", maxGeneratedPasswordLength)
		}
		fixed := len(prefix) + len(suffix)
		if fixed > maxLen {
			return "", errutil.BadRequest("Secret validation rule requires a prefix and suffix longer than its maximum length (%d characters)", maxLen)
		}
		minFill, maxFill := max(0, minLen-fixed), maxLen-fixed
		fill, err := randomBetween(minFill, maxFill)
		if err != nil {
			return "", err
		}
		middle = randomString(constrainedCharPool, fill)
	}
	password := prefix + middle + suffix
	if len([]rune(password)) > maxGeneratedPasswordLength {
		return "", errutil.BadRequest("Secret validation rule produced a value longer than the maximum allowed (%d characters). Adjust the rule's regex pattern or length constraints.", maxGeneratedPasswordLength)
	}
	if !safePasswordAlphabet.MatchString(password) {
		return "", errutil.BadRequest("Secret validation rule produced a value containing characters outside the allowed alphabet (A-Z, a-z, 0-9, and -_.~!*). " +
			"Adjust the rule's regex pattern, required prefix, and required suffix to use only safe characters.")
	}
	return password, nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// randomBetween returns a uniformly random integer in [lo, hi].
func randomBetween(lo, hi int) (int, error) {
	if hi <= lo {
		return lo, nil
	}
	n, err := rand.Int(rand.Reader, big.NewInt(int64(hi-lo+1)))
	if err != nil {
		return 0, err
	}
	return lo + int(n.Int64()), nil
}

// generateFromRegex writes a random string the expression matches, the way RandExp does: anchors and
// boundaries produce nothing, unbounded quantifiers repeat at most regexUnboundedRepeat extra times.
func generateFromRegex(b *strings.Builder, re *syntax.Regexp) error {
	switch re.Op {
	case syntax.OpNoMatch:
		return errutil.BadRequest("pattern matches nothing")
	case syntax.OpEmptyMatch, syntax.OpBeginLine, syntax.OpEndLine, syntax.OpBeginText, syntax.OpEndText,
		syntax.OpWordBoundary, syntax.OpNoWordBoundary:
		return nil
	case syntax.OpLiteral:
		b.WriteString(string(re.Rune))
		return nil
	case syntax.OpCharClass:
		r, err := randomRuneFromClass(re.Rune)
		if err != nil {
			return err
		}
		b.WriteRune(r)
		return nil
	case syntax.OpAnyChar, syntax.OpAnyCharNotNL:
		r, err := randomBetween(printableLow, printableHigh)
		if err != nil {
			return err
		}
		b.WriteRune(rune(r))
		return nil
	case syntax.OpCapture:
		return generateFromRegex(b, re.Sub[0])
	case syntax.OpStar:
		return repeatRegex(b, re.Sub[0], 0, -1)
	case syntax.OpPlus:
		return repeatRegex(b, re.Sub[0], 1, -1)
	case syntax.OpQuest:
		return repeatRegex(b, re.Sub[0], 0, 1)
	case syntax.OpRepeat:
		return repeatRegex(b, re.Sub[0], re.Min, re.Max)
	case syntax.OpConcat:
		for _, sub := range re.Sub {
			if err := generateFromRegex(b, sub); err != nil {
				return err
			}
		}
		return nil
	case syntax.OpAlternate:
		i, err := randomBetween(0, len(re.Sub)-1)
		if err != nil {
			return err
		}
		return generateFromRegex(b, re.Sub[i])
	}
	return errutil.BadRequest("unsupported regex operator %s", re.Op)
}

func repeatRegex(b *strings.Builder, re *syntax.Regexp, lo, hi int) error {
	if hi < 0 {
		hi = lo + regexUnboundedRepeat
	}
	n, err := randomBetween(lo, hi)
	if err != nil {
		return err
	}
	for range n {
		if err := generateFromRegex(b, re); err != nil {
			return err
		}
		if b.Len() > maxGeneratedPasswordLength {
			return nil
		}
	}
	return nil
}

// randomRuneFromClass picks a rune from a class given as [lo, hi] pairs, preferring its printable ASCII
// part the way RandExp draws negated classes from its printable default range.
func randomRuneFromClass(pairs []rune) (rune, error) {
	printable := make([]rune, 0, len(pairs))
	for i := 0; i+1 < len(pairs); i += 2 {
		lo, hi := max(pairs[i], printableLow), min(pairs[i+1], printableHigh)
		if lo <= hi {
			printable = append(printable, lo, hi)
		}
	}
	if len(printable) > 0 {
		pairs = printable
	}
	total := 0
	for i := 0; i+1 < len(pairs); i += 2 {
		total += int(pairs[i+1]-pairs[i]) + 1
	}
	if total == 0 {
		return 0, errutil.BadRequest("empty character class")
	}
	n, err := randomBetween(0, total-1)
	if err != nil {
		return 0, err
	}
	for i := 0; i+1 < len(pairs); i += 2 {
		size := int(pairs[i+1]-pairs[i]) + 1
		if n < size {
			return pairs[i] + rune(n), nil
		}
		n -= size
	}
	return 0, errutil.BadRequest("empty character class")
}
