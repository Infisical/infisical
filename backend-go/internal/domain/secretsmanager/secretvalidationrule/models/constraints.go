// Package models holds secret validation rules: the constraints a rule sets on a secret key, a secret
// value or a generated password, where in a project the rule applies, and how two rules conflict.
package models

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	MaxReuseVersions       = 25
	MaxSecretLength        = 65536
	MaxGeneratedLength     = 2048
	MaxPatternLength       = 4096
	MaxAffixLength         = 1024
	maxDescriptionLength   = 500
	maxSecretPathLength    = 1024
	maxEnvironmentSlugSize = 64
)

type Target string

const (
	TargetKey      Target = "key"
	TargetValue    Target = "value"
	TargetPassword Target = "password"
)

// MaxLength is the largest length bound a rule may set for the target: a generated credential is
// bounded by what the generator can produce, a stored secret is not.
func (t Target) MaxLength() int {
	if t == TargetPassword {
		return MaxGeneratedLength
	}
	return MaxSecretLength
}

// Constraints is what a rule asks of one target. A nil field is not enforced. The two reuse fields
// exist only on a secret value.
type Constraints struct {
	MinLength                *int
	MaxLength                *int
	RegexPattern             *string
	RequiredPrefix           *string
	RequiredSuffix           *string
	UniqueAcrossLastVersions *int
	UniqueWithinScope        *bool
}

// Issue is one reason a constraint set is malformed, with the field it concerns.
type Issue struct {
	Field   string
	Message string
}

// Check reports malformed bounds the way the TS schema does.
func (c *Constraints) Check(target Target) []Issue {
	var issues []Issue
	length := func(field string, v *int, maxValue int) {
		if v == nil {
			return
		}
		if *v < 1 {
			issues = append(issues, Issue{field, "Number must be greater than or equal to 1"})
		} else if *v > maxValue {
			issues = append(issues, Issue{field, fmt.Sprintf("Number must be less than or equal to %d", maxValue)})
		}
	}
	length("minLength", c.MinLength, target.MaxLength())
	length("maxLength", c.MaxLength, target.MaxLength())
	length("uniqueAcrossLastVersions", c.UniqueAcrossLastVersions, MaxReuseVersions)
	if c.RegexPattern != nil {
		pattern := strings.TrimSpace(*c.RegexPattern)
		c.RegexPattern = &pattern
		switch n := utf8.RuneCountInString(pattern); {
		case n < 1:
			issues = append(issues, Issue{"regexPattern", "String must contain at least 1 character(s)"})
		case n > MaxPatternLength:
			issues = append(issues, Issue{"regexPattern", fmt.Sprintf("String must contain at most %d character(s)", MaxPatternLength)})
		default:
			if _, err := regexp.Compile(pattern); err != nil {
				issues = append(issues, Issue{"regexPattern", "Must be a valid regular expression"})
			}
		}
	}
	affix := func(field string, v *string) {
		if v == nil {
			return
		}
		if n := utf8.RuneCountInString(*v); n < 1 {
			issues = append(issues, Issue{field, "String must contain at least 1 character(s)"})
		} else if n > MaxAffixLength {
			issues = append(issues, Issue{field, fmt.Sprintf("String must contain at most %d character(s)", MaxAffixLength)})
		}
	}
	affix("requiredPrefix", c.RequiredPrefix)
	affix("requiredSuffix", c.RequiredSuffix)
	if c.MinLength != nil && c.MaxLength != nil && *c.MinLength > *c.MaxLength {
		issues = append(issues, Issue{"minLength",
			fmt.Sprintf("Minimum length (%d) cannot be greater than maximum length (%d)", *c.MinLength, *c.MaxLength)})
	}
	return issues
}

// setFields lists the fields this set constrains, as "<target>.<field>".
func (c *Constraints) setFields(target Target) []string {
	if c == nil {
		return nil
	}
	var out []string
	add := func(name string, set bool) {
		if set {
			out = append(out, string(target)+"."+name)
		}
	}
	add("minLength", c.MinLength != nil)
	add("maxLength", c.MaxLength != nil)
	add("regexPattern", c.RegexPattern != nil)
	add("requiredPrefix", c.RequiredPrefix != nil)
	add("requiredSuffix", c.RequiredSuffix != nil)
	add("uniqueAcrossLastVersions", c.UniqueAcrossLastVersions != nil)
	add("uniqueWithinScope", c.UniqueWithinScope != nil)
	return out
}

func (c *Constraints) constrainsAnything() bool {
	return len(c.setFields(TargetKey)) > 0
}

// Kind names a single check, in the words a violation reports it with.
type Kind string

const (
	KindMinLength      Kind = "min-length"
	KindMaxLength      Kind = "max-length"
	KindRegexPattern   Kind = "regex-pattern"
	KindRequiredPrefix Kind = "required-prefix"
	KindRequiredSuffix Kind = "required-suffix"
	KindReuseVersions  Kind = "reuse-previous-versions"
	KindReuseInScope   Kind = "reuse-other-secrets-in-scope"
)

func (k Kind) Label() string {
	switch k {
	case KindMinLength:
		return "Minimum length"
	case KindMaxLength:
		return "Maximum length"
	case KindRegexPattern:
		return "Regex pattern"
	case KindRequiredPrefix:
		return "Required prefix"
	case KindRequiredSuffix:
		return "Required suffix"
	case KindReuseVersions:
		return "Prevent reuse of previous secret values"
	case KindReuseInScope:
		return "Prevent reuse of a value another secret in scope already holds"
	}
	return string(k)
}

// DuplicateSecret is where a value another secret already holds was found.
type DuplicateSecret struct {
	Key         string
	Environment string
	SecretPath  string
}

type Violation struct {
	Kind        Kind
	Message     string
	DuplicateOf *DuplicateSecret
}

// Evaluate returns every way value breaks the length, pattern and affix constraints. Lengths count
// UTF-16 code units, as JavaScript's String.length does.
func (c *Constraints) Evaluate(target Target, value string) []Violation {
	var out []Violation
	label := string(target)
	n := utf16Len(value)
	if c.MinLength != nil && n < *c.MinLength {
		out = append(out, Violation{Kind: KindMinLength, Message: fmt.Sprintf("%s must be at least %d characters (got %d)", label, *c.MinLength, n)})
	}
	if c.MaxLength != nil && n > *c.MaxLength {
		out = append(out, Violation{Kind: KindMaxLength, Message: fmt.Sprintf("%s must be at most %d characters (got %d)", label, *c.MaxLength, n)})
	}
	if c.RegexPattern != nil {
		if re, err := regexp.Compile(*c.RegexPattern); err != nil || !re.MatchString(value) {
			out = append(out, Violation{Kind: KindRegexPattern, Message: fmt.Sprintf("%s must match pattern %s", label, *c.RegexPattern)})
		}
	}
	if c.RequiredPrefix != nil && !strings.HasPrefix(value, *c.RequiredPrefix) {
		out = append(out, Violation{Kind: KindRequiredPrefix, Message: fmt.Sprintf("%s must start with \"%s\"", label, *c.RequiredPrefix)})
	}
	if c.RequiredSuffix != nil && !strings.HasSuffix(value, *c.RequiredSuffix) {
		out = append(out, Violation{Kind: KindRequiredSuffix, Message: fmt.Sprintf("%s must end with \"%s\"", label, *c.RequiredSuffix)})
	}
	return out
}

func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xFFFF {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// Merge combines the constraints of every rule covering one generated credential: lengths take the
// strictest bound, and the other fields can only come from one rule since overlap is refused on save.
func Merge(sets []Constraints) Constraints {
	var merged Constraints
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

func containsAny(a, b []string) []string {
	var out []string
	for _, f := range a {
		if slices.Contains(b, f) {
			out = append(out, f)
		}
	}
	return out
}
