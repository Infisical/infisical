package validate

import (
	"regexp"

	"github.com/infisical/api/internal/platform/errutil"
)

// PasswordRequirement is one rule of a password policy. The policy is served to clients, which
// evaluate the same patterns to show live feedback, so the JSON names are part of the API.
type PasswordRequirement struct {
	Code              string   `json:"code"`
	Message           string   `json:"message"`
	ValidationMessage string   `json:"validationMessage"`
	IsPrimary         bool     `json:"isPrimary"`
	Patterns          []string `json:"patterns"`
	// Flags are JavaScript RegExp flags for the client. Go's regexp is always Unicode-aware.
	Flags                    string `json:"flags,omitempty"`
	MaxConsecutiveCharacters int    `json:"maxConsecutiveCharacters,omitempty"`
	// ShouldMatch false turns the rule into "must not match".
	ShouldMatch bool `json:"shouldMatch"`
}

type PasswordPolicy struct {
	Requirements []PasswordRequirement `json:"requirements"`
}

var (
	minimumLengthRequirement = PasswordRequirement{
		Code: "minimumLength", Patterns: []string{`^[\s\S]{14,}$`}, Flags: "u", ShouldMatch: true,
		Message: "At least 14 characters", ValidationMessage: "Password must contain at least 14 characters", IsPrimary: true,
	}
	maximumLengthRequirement = PasswordRequirement{
		Code: "maximumLength", Patterns: []string{`^[\s\S]{0,100}$`}, Flags: "u", ShouldMatch: true,
		Message: "At most 100 characters", ValidationMessage: "Password must contain at most 100 characters",
	}
	letterRequirement = PasswordRequirement{
		Code: "letter", Patterns: []string{`\p{L}`}, Flags: "u", ShouldMatch: true,
		Message: "At least 1 letter", ValidationMessage: "Password must contain at least 1 letter", IsPrimary: true,
	}
	numberOrSpecialRequirement = PasswordRequirement{
		Code: "numberOrSpecial", Patterns: []string{`[\d!@#$%^&*(),.?":{}|<>]|[^\p{L}\p{N}\s]`}, Flags: "u", ShouldMatch: true,
		Message:           "At least 1 number or special character",
		ValidationMessage: "Password must contain at least 1 number or special character", IsPrimary: true,
	}
	repeatedCharactersRequirement = PasswordRequirement{
		Code: "repeatedCharacters", Patterns: []string{`\s{4,}`}, MaxConsecutiveCharacters: 3,
		Message:           "No more than 3 repeated consecutive characters",
		ValidationMessage: "Password cannot contain more than 3 repeated consecutive characters",
	}
	escapeCharactersRequirement = PasswordRequirement{
		Code: "escapeCharacters", Patterns: []string{`[\n\t\r\\]`},
		Message: "No escape characters", ValidationMessage: "Password cannot contain escape characters",
	}
)

// UserPasswordPolicy is the policy for account passwords.
var UserPasswordPolicy = PasswordPolicy{Requirements: []PasswordRequirement{
	minimumLengthRequirement,
	maximumLengthRequirement,
	letterRequirement,
	numberOrSpecialRequirement,
	repeatedCharactersRequirement,
	escapeCharactersRequirement,
}}

// PKCS12PasswordPolicy is stricter: it needs both a number and a special character.
var PKCS12PasswordPolicy = PasswordPolicy{Requirements: []PasswordRequirement{
	minimumLengthRequirement,
	maximumLengthRequirement,
	letterRequirement,
	{
		Code: "number", Patterns: []string{`\p{N}`}, Flags: "u", ShouldMatch: true,
		Message: "At least 1 number", ValidationMessage: "Password must contain at least 1 number", IsPrimary: true,
	},
	{
		Code: "special", Patterns: []string{`[^\p{L}\p{N}\s]`}, Flags: "u", ShouldMatch: true,
		Message: "At least 1 special character", ValidationMessage: "Password must contain at least 1 special character", IsPrimary: true,
	},
	repeatedCharactersRequirement,
	escapeCharactersRequirement,
}}

func hasMoreThanMaxConsecutive(password string, maxConsecutive int) bool {
	var previous rune
	count := 0
	for i, character := range password {
		if i > 0 && character == previous {
			count++
		} else {
			previous, count = character, 1
		}
		if count > maxConsecutive {
			return true
		}
	}
	return false
}

// Meets reports whether the password satisfies the requirement. A pattern that does not compile
// counts as not matching.
func (r *PasswordRequirement) Meets(password string) bool {
	matches := false
	for _, pattern := range r.Patterns {
		compiled, err := regexp.Compile(pattern)
		if err == nil && compiled.MatchString(password) {
			matches = true
			break
		}
	}
	if !matches && r.MaxConsecutiveCharacters > 0 {
		matches = hasMoreThanMaxConsecutive(password, r.MaxConsecutiveCharacters)
	}
	return matches == r.ShouldMatch
}

// Problems returns the validation message of every requirement the password misses, in policy
// order. The password is judged as given: it is never trimmed.
func (p PasswordPolicy) Problems(password string) []string {
	var problems []string
	for _, requirement := range p.Requirements {
		if !requirement.Meets(password) {
			problems = append(problems, requirement.ValidationMessage)
		}
	}
	return problems
}

// Check returns nil for a password that meets the policy, and otherwise the 422 validation error a
// route reports: one issue per missed requirement, each at path (the field's place in the request,
// such as "body", "password").
func (p PasswordPolicy) Check(password string, path ...any) error {
	problems := p.Problems(password)
	if len(problems) == 0 {
		return nil
	}
	if path == nil {
		path = []any{}
	}
	issues := make([]errutil.Issue, len(problems))
	for i, problem := range problems {
		issues[i] = errutil.Issue{Code: "custom", Message: problem, Path: path}
	}
	return &errutil.ValidationError{Issues: issues}
}
