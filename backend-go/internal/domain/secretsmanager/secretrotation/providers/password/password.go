// Package password generates the passwords secret rotations set, under a rotation's password requirements.
package password

import (
	"crypto/rand"
	"fmt"
	"math/big"
	"strings"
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

// GeneratePassword returns the required characters of each class, fills the rest of the length from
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
