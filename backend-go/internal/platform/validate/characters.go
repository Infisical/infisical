// Package validate holds the input rules shared across domains: character sets, emails, hostnames,
// passwords and the text that may enter an audit log. Everything here is pure; the checks that
// resolve DNS or make requests live in the ssrf subpackage.
package validate

import (
	"regexp"
	"strings"
)

// CharacterType names a set of characters a field may contain. The names appear in validation
// messages, so they match the TypeScript backend's.
type CharacterType string

const (
	Alphabets               CharacterType = "alphabets"
	Numbers                 CharacterType = "numbers"
	AlphaNumeric            CharacterType = "alpha-numeric"
	Spaces                  CharacterType = "spaces"
	SpecialCharacters       CharacterType = "specialCharacters"
	Punctuation             CharacterType = "punctuation"
	Period                  CharacterType = "period"
	Underscore              CharacterType = "underscore"
	Colon                   CharacterType = "colon"
	ForwardSlash            CharacterType = "forwardSlash"
	Equals                  CharacterType = "equals"
	Plus                    CharacterType = "plus"
	Hyphen                  CharacterType = "hyphen"
	At                      CharacterType = "at"
	Asterisk                CharacterType = "asterisk"
	Ampersand               CharacterType = "ampersand"
	Question                CharacterType = "question"
	Hash                    CharacterType = "hash"
	Percent                 CharacterType = "percent"
	Dollar                  CharacterType = "dollar"
	Caret                   CharacterType = "caret"
	Backtick                CharacterType = "backtick"
	Pipe                    CharacterType = "pipe"
	Backslash               CharacterType = "backslash"
	OpenParen               CharacterType = "openParen"
	CloseParen              CharacterType = "closeParen"
	OpenBracket             CharacterType = "openBracket"
	CloseBracket            CharacterType = "closeBracket"
	OpenBrace               CharacterType = "openBrace"
	CloseBrace              CharacterType = "closeBrace"
	LessThan                CharacterType = "lessThan"
	GreaterThan             CharacterType = "greaterThan"
	SingleQuote             CharacterType = "singleQuote"
	DoubleQuote             CharacterType = "doubleQuote"
	Comma                   CharacterType = "comma"
	Semicolon               CharacterType = "semicolon"
	Exclamation             CharacterType = "exclamation"
	Fullstop                CharacterType = "fullStop"
	UnicodeLettersAndDigits CharacterType = "unicodeLettersAndDigits"
)

// characterClass is what each type contributes to a regexp character class.
var characterClass = map[CharacterType]string{
	Alphabets:               `a-zA-Z`,
	Numbers:                 `0-9`,
	AlphaNumeric:            `a-zA-Z0-9`,
	Spaces:                  `\s`,
	SpecialCharacters:       `!@#$%^&*()_+\-=\[\]{}|;:'",.<>/?\\`,
	Punctuation:             `\.\,\;\:\!\?`,
	Colon:                   `\:`,
	ForwardSlash:            `\/`,
	Underscore:              `_`,
	Hyphen:                  `\-`,
	Period:                  `\.`,
	Equals:                  `=`,
	Plus:                    `\+`,
	At:                      `@`,
	Asterisk:                `\*`,
	Ampersand:               `&`,
	Question:                `\?`,
	Hash:                    `#`,
	Percent:                 `%`,
	Dollar:                  `\$`,
	Caret:                   `\^`,
	Backtick:                "`",
	Pipe:                    `\|`,
	Backslash:               `\\`,
	OpenParen:               `\(`,
	CloseParen:              `\)`,
	OpenBracket:             `\[`,
	CloseBracket:            `\]`,
	OpenBrace:               `\{`,
	CloseBrace:              `\}`,
	LessThan:                `<`,
	GreaterThan:             `>`,
	SingleQuote:             `'`,
	DoubleQuote:             `"`,
	Comma:                   `,`,
	Semicolon:               `;`,
	Exclamation:             `!`,
	Fullstop:                `.`,
	UnicodeLettersAndDigits: `\p{L}\p{N}`,
}

// Characters returns a check that a string is non-empty and made only of the allowed character
// types. Build it once at package level: it compiles a regexp.
func Characters(allowed ...CharacterType) func(string) bool {
	var class strings.Builder
	for _, characterType := range allowed {
		class.WriteString(characterClass[characterType])
	}
	pattern := regexp.MustCompile(`^[` + class.String() + `]+$`)
	return pattern.MatchString
}

// CharactersMessage is the validation message for a field that failed Characters(allowed...).
func CharactersMessage(fieldName string, allowed ...CharacterType) string {
	names := make([]string, len(allowed))
	for i, characterType := range allowed {
		names[i] = string(characterType)
	}
	return fieldName + " can only contain " + strings.Join(names, ",")
}

// IsValidFolderName allows letters, digits, dashes and underscores.
var IsValidFolderName = Characters(AlphaNumeric, Hyphen, Underscore)

// IsValidSecretPath checks every folder name of a slash-separated path.
func IsValidSecretPath(path string) bool {
	for name := range strings.SplitSeq(path, "/") {
		if name != "" && !IsValidFolderName(name) {
			return false
		}
	}
	return true
}
