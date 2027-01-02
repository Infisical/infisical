package password_test

import (
	"testing"
	"unicode"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/password"
)

func TestGenerate_HonoursRequirements(t *testing.T) {
	generated, err := password.Generate(password.Requirements{
		Length: 20, Required: password.RequiredCharacters{Digits: 5, Symbols: 2}, AllowedSymbols: "#",
	})
	if err != nil {
		t.Fatal(err)
	}
	digits, symbols := 0, 0
	for _, r := range generated {
		switch {
		case unicode.IsDigit(r):
			digits++
		case r == '#':
			symbols++
		default:
			t.Fatalf("unexpected character %q in %s", r, generated)
		}
	}
	if len(generated) != 20 || digits < 5 || symbols < 2 {
		t.Fatalf("got %s", generated)
	}
}
