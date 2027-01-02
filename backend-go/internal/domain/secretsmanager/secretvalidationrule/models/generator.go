package models

import (
	"crypto/rand"
	"math/big"
	"regexp"
	"regexp/syntax"
	"strings"
	"unicode/utf8"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	defaultMinLength = 16
	defaultMaxLength = 64
	dryRunIterations = 100
	// randexp's cap on an unbounded repeat beyond its minimum.
	maxUnboundedRepeat = 100
	charPool           = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~!*"
)

var safePasswordAlphabet = regexp.MustCompile(`^[A-Za-z0-9\-_.~!*]+$`)

// GeneratePassword ports the TS generator (and the frontend's): a regex pattern decides the middle
// outright and the length bounds are ignored; otherwise a random fill sized to the bounds. The
// prefix and suffix always wrap the middle.
func GeneratePassword(c Constraints) (string, error) {
	prefix, suffix := deref(c.RequiredPrefix), deref(c.RequiredSuffix)
	var middle string
	if c.RegexPattern != nil && *c.RegexPattern != "" {
		re, err := syntax.Parse(*c.RegexPattern, syntax.Perl)
		if err != nil {
			return "", errutil.BadRequest("Secret validation rule contains an invalid regex pattern: %s", *c.RegexPattern)
		}
		var b strings.Builder
		if err := generate(&b, re); err != nil {
			return "", errutil.BadRequest("Could not generate a value from regex pattern: %s", *c.RegexPattern)
		}
		middle = b.String()
	} else {
		minLength := defaultMinLength
		if c.MinLength != nil {
			minLength = *c.MinLength
		}
		maxLength := max(defaultMaxLength, minLength)
		if c.MaxLength != nil {
			maxLength = *c.MaxLength
		}
		if minLength > maxLength {
			if c.MinLength == nil {
				return "", errutil.BadRequest("Secret validation rule sets a maximum length of %d, below the %d character minimum used when no minimum is set. Set a minimum length as well.", maxLength, defaultMinLength)
			}
			return "", errutil.BadRequest("Secret validation rule has a minimum length (%d) above its maximum length (%d)", minLength, maxLength)
		}
		if maxLength > MaxGeneratedLength {
			return "", errutil.BadRequest("Secret validation rule length constraints exceed the maximum allowed (%d characters)", MaxGeneratedLength)
		}
		fixed := utf16Len(prefix) + utf16Len(suffix)
		if fixed > maxLength {
			return "", errutil.BadRequest("Secret validation rule requires a prefix and suffix longer than its maximum length (%d characters)", maxLength)
		}
		minFill, maxFill := max(0, minLength-fixed), maxLength-fixed
		fill := minFill + randInt(maxFill-minFill+1)
		buf := make([]byte, fill)
		for i := range buf {
			buf[i] = charPool[randInt(len(charPool))]
		}
		middle = string(buf)
	}
	password := prefix + middle + suffix
	if utf16Len(password) > MaxGeneratedLength {
		return "", errutil.BadRequest("Secret validation rule produced a value longer than the maximum allowed (%d characters). Adjust the rule's regex pattern or length constraints.", MaxGeneratedLength)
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

func randInt(n int) int {
	if n <= 1 {
		return 0
	}
	v, err := rand.Int(rand.Reader, big.NewInt(int64(n)))
	if err != nil {
		panic(err) // crypto/rand never fails on supported platforms
	}
	return int(v.Int64())
}

// printable is randexp's default range, used for "." and negated classes.
var printable = []rune{32, 126}

func generate(b *strings.Builder, re *syntax.Regexp) error {
	switch re.Op {
	case syntax.OpLiteral:
		b.WriteString(string(re.Rune))
	case syntax.OpCharClass:
		ranges := intersect(re.Rune, printable)
		if len(ranges) == 0 {
			ranges = re.Rune
		}
		if len(ranges) == 0 {
			return errutil.BadRequest("empty class")
		}
		b.WriteRune(pick(ranges))
	case syntax.OpAnyChar, syntax.OpAnyCharNotNL:
		b.WriteRune(pick(printable))
	case syntax.OpCapture:
		return generate(b, re.Sub[0])
	case syntax.OpConcat:
		for _, sub := range re.Sub {
			if err := generate(b, sub); err != nil {
				return err
			}
		}
	case syntax.OpAlternate:
		return generate(b, re.Sub[randInt(len(re.Sub))])
	case syntax.OpStar, syntax.OpPlus, syntax.OpQuest, syntax.OpRepeat:
		lo, hi := repeatBounds(re)
		for range lo + randInt(hi-lo+1) {
			if err := generate(b, re.Sub[0]); err != nil {
				return err
			}
		}
	case syntax.OpEmptyMatch, syntax.OpBeginLine, syntax.OpEndLine, syntax.OpBeginText, syntax.OpEndText,
		syntax.OpWordBoundary, syntax.OpNoWordBoundary:
	default:
		return errutil.BadRequest("unsupported")
	}
	return nil
}

func repeatBounds(re *syntax.Regexp) (int, int) {
	switch re.Op {
	case syntax.OpStar:
		return 0, maxUnboundedRepeat
	case syntax.OpPlus:
		return 1, 1 + maxUnboundedRepeat
	case syntax.OpQuest:
		return 0, 1
	}
	if re.Max < 0 {
		return re.Min, re.Min + maxUnboundedRepeat
	}
	return re.Min, re.Max
}

func intersect(ranges, window []rune) []rune {
	var out []rune
	for i := 0; i+1 < len(ranges); i += 2 {
		lo, hi := max(ranges[i], window[0]), min(ranges[i+1], window[1])
		if lo <= hi {
			out = append(out, lo, hi)
		}
	}
	return out
}

func pick(ranges []rune) rune {
	total := 0
	for i := 0; i+1 < len(ranges); i += 2 {
		total += int(ranges[i+1]-ranges[i]) + 1
	}
	n := randInt(total)
	for i := 0; i+1 < len(ranges); i += 2 {
		size := int(ranges[i+1]-ranges[i]) + 1
		if n < size {
			return ranges[i] + rune(n)
		}
		n -= size
	}
	return utf8.RuneError
}
