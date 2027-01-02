// Package password generates the passwords secret rotations set, under a rotation's password requirements.
package password

import (
	"crypto/rand"
	"errors"
	"fmt"
	"math/big"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

type RequiredCharacters struct {
	Digits    int `json:"digits"`
	Lowercase int `json:"lowercase"`
	Uppercase int `json:"uppercase"`
	Symbols   int `json:"symbols"`
}

type Requirements struct {
	Length         int                `json:"length"`
	Required       RequiredCharacters `json:"required"`
	AllowedSymbols string             `json:"allowedSymbols,omitempty"`
}

const defaultSymbols = "-_.~!*"

var (
	Default = Requirements{
		Length:         48,
		Required:       RequiredCharacters{Lowercase: 1, Uppercase: 1, Digits: 1},
		AllowedSymbols: defaultSymbols,
	}
	// OracleDB passwords are at most 30 characters.
	Oracle = Requirements{
		Length:         30,
		Required:       RequiredCharacters{Lowercase: 1, Uppercase: 1, Digits: 1},
		AllowedSymbols: defaultSymbols,
	}
)

// Generate returns the required characters of each class, fills the rest of the length from
// the required classes, and shuffles the result.
func Generate(req Requirements) (string, error) {
	symbols := req.AllowedSymbols
	if symbols == "" {
		symbols = defaultSymbols
	}
	classes := []struct {
		chars string
		count int
	}{
		{"abcdefghijklmnopqrstuvwxyz", req.Required.Lowercase},
		{"ABCDEFGHIJKLMNOPQRSTUVWXYZ", req.Required.Uppercase},
		{"0123456789", req.Required.Digits},
		{symbols, req.Required.Symbols},
	}
	var parts []byte
	var allowed strings.Builder
	requiredTotal := 0
	for _, class := range classes {
		requiredTotal += class.count
		if class.count <= 0 {
			continue
		}
		allowed.WriteString(class.chars)
		for range class.count {
			c, err := pick(class.chars)
			if err != nil {
				return "", err
			}
			parts = append(parts, c)
		}
	}
	for range max(req.Length-requiredTotal, 0) {
		c, err := pick(allowed.String())
		if err != nil {
			return "", err
		}
		parts = append(parts, c)
	}
	for i := len(parts) - 1; i > 0; i-- {
		j, err := randomInt(i + 1)
		if err != nil {
			return "", err
		}
		parts[i], parts[j] = parts[j], parts[i]
	}
	return string(parts), nil
}

func pick(chars string) (byte, error) {
	if chars == "" {
		return 0, fmt.Errorf("Failed to generate password: no characters to choose from")
	}
	i, err := randomInt(len(chars))
	if err != nil {
		return 0, err
	}
	return chars[i], nil
}

func randomInt(n int) (int, error) {
	v, err := rand.Int(rand.Reader, big.NewInt(int64(n)))
	if err != nil {
		return 0, fmt.Errorf("Failed to generate password: %w", err)
	}
	return int(v.Int64()), nil
}

const mask = "*******************"

// RedactedMessage is err's message with the given passwords masked. The message is stored and shown
// as the rotation's last message, so generated passwords must never reach it.
func RedactedMessage(err error, passwords ...string) string {
	message := err.Error()
	if message == "" {
		return "Unknown error"
	}
	for _, p := range passwords {
		if p != "" {
			message = strings.ReplaceAll(message, p, mask)
		}
	}
	return message
}

// Redact masks the passwords in err's message. An *errutil.Error already carries a message meant for
// the client and passes through unchanged.
func Redact(err error, passwords ...string) error {
	if err == nil {
		return nil
	}
	var refusal *errutil.Error
	if errors.As(err, &refusal) {
		return err
	}
	return errors.New(RedactedMessage(err, passwords...))
}
