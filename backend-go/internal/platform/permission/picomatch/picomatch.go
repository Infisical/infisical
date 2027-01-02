// Package picomatch matches strings against glob patterns exactly as the picomatch npm package (4.0.7)
// does. The TS backend evaluates `$glob` permission conditions with picomatch, so permission checks
// only agree between the two backends if the matcher does.
package picomatch

import (
	"errors"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/dlclark/regexp2"
)

// MaxPatternLength is picomatch's limit on a pattern, in UTF-16 code units.
const MaxPatternLength = 65536

var ErrEmptyPattern = errors.New("Expected pattern to be a non-empty string")

// matchTimeout bounds a single match, since patterns come from user-written permission rules.
const matchTimeout = 2 * time.Second

type Options struct {
	// Dot lets wildcards match a path segment that starts with a dot.
	Dot bool
	// Bash is picomatch's `bash: true`: a single star matches across slashes, as a globstar does.
	Bash bool
}

// Matcher is a compiled pattern, safe for concurrent use.
type Matcher struct {
	pattern string
	regex   *regexp2.Regexp
}

// Compile ports `picomatch(pattern, options)`. Matching always ignores a trailing slash where picomatch
// does with `strictSlashes: false`, which is also picomatch's default.
func Compile(pattern string, opts Options) (*Matcher, error) {
	if pattern == "" {
		return nil, ErrEmptyPattern
	}
	if !Validate(pattern) {
		return nil, errors.New("Input length exceeds maximum allowed length: 65536")
	}
	regex, err := regexp2.Compile(regexSource(pattern, opts.Dot, opts.Bash), regexp2.ECMAScript)
	if err != nil {
		// picomatch falls back to /$^/, which matches nothing, when the generated regex is invalid.
		regex = nil
	} else {
		regex.MatchTimeout = matchTimeout
	}
	return &Matcher{pattern: pattern, regex: regex}, nil
}

func (m *Matcher) Match(input string) bool {
	if input == "" {
		return false
	}
	if input == m.pattern {
		return true
	}
	if m.regex == nil {
		return false
	}
	matched, err := m.regex.MatchString(input)
	return err == nil && matched
}

// IsMatch ports `picomatch.isMatch(input, pattern, { strictSlashes: false })`. An empty pattern, which
// makes picomatch throw, matches nothing.
func IsMatch(input, pattern string) bool {
	matcher, err := Compile(pattern, Options{})
	if err != nil {
		return false
	}
	return matcher.Match(input)
}

// Validate reports whether `picomatch.parse` accepts the pattern. Without strict brackets the only
// thing it rejects is a pattern over the length limit.
func Validate(pattern string) bool {
	if len(pattern) <= MaxPatternLength {
		return true
	}
	return len(utf16.Encode([]rune(pattern))) <= MaxPatternLength
}

// IsGlob ports `picomatch.scan(pattern).isGlob`.
func IsGlob(pattern string) bool {
	input := []rune(pattern)
	last := len(input) - 1
	index := -1
	start := 0
	braces := 0
	braceEscaped := false

	eos := func() bool { return index >= last }
	advance := func() rune {
		index++
		if index < len(input) {
			return input[index]
		}
		return 0
	}
	peek := func() rune {
		if index+1 < len(input) {
			return input[index+1]
		}
		return 0
	}

	for index < last {
		code := advance()

		if code == '\\' {
			if advance() == '{' {
				braceEscaped = true
			}
			continue
		}

		if braceEscaped || code == '{' {
			braces++
			for !eos() {
				code = advance()
				if code == 0 {
					break
				}
				if code == '\\' {
					advance()
					continue
				}
				if code == '{' {
					braces++
					continue
				}
				if !braceEscaped && code == '.' {
					code = advance()
					if code == '.' {
						return true
					}
				}
				if !braceEscaped && code == ',' {
					return true
				}
				if code == '}' {
					braces--
					if braces == 0 {
						break
					}
				}
			}
			return false
		}

		if code == '/' {
			continue
		}

		isExtglobChar := code == '+' || code == '@' || code == '*' || code == '?' || code == '!'
		if isExtglobChar && peek() == '(' {
			return true
		}
		if code == '*' || code == '?' {
			return true
		}
		if code == '[' {
			for !eos() {
				next := advance()
				if next == 0 {
					break
				}
				if next == '\\' {
					advance()
					continue
				}
				if next == ']' {
					return true
				}
			}
			return false
		}
		if code == '!' && index == start {
			start++
			continue
		}
		if code == '(' {
			return true
		}
	}
	return false
}

// ContainsGlobPatterns reports whether a secret path holds a glob character.
func ContainsGlobPatterns(secretPath string) bool {
	return strings.ContainsAny(secretPath, "*?[]{}")
}
