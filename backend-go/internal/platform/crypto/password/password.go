// Package password hashes and checks passwords and other low-entropy secrets
// (API key secrets, recovery codes). Outside FIPS mode hashes are bcrypt; in
// FIPS mode they are PBKDF2-HMAC-SHA256 in the "$v1$<cost>$<base64>" format.
package password

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"golang.org/x/crypto/bcrypt"

	"github.com/infisical/api/internal/platform/crypto/b64"
	"github.com/infisical/api/internal/platform/crypto/cryptoerr"
	"github.com/infisical/api/internal/platform/crypto/fips"
)

const (
	fipsPrefix        = "$v1$"
	fipsMinCostFactor = 10
	fipsMaxCostFactor = 20
	fipsSaltSize      = 16
	fipsKeySize       = 32

	// bcrypt reads at most 72 bytes of password. node-bcrypt silently ignores
	// the rest, where x/crypto/bcrypt refuses longer input.
	bcryptMaxPasswordBytes = 72
	bcryptHashLength       = 60
)

// Hash hashes password with the scheme the instance's FIPS mode selects.
func Hash(password string, saltRounds int) (string, error) {
	fipsEnabled, err := fips.Enabled()
	if err != nil {
		return "", err
	}
	if fipsEnabled {
		return HashFIPS(password, saltRounds)
	}
	return HashBcrypt(password, saltRounds)
}

// Compare reports whether password matches hash. A hash of the other scheme,
// or a malformed one, is a mismatch rather than an error.
func Compare(password, hash string) (bool, error) {
	fipsEnabled, err := fips.Enabled()
	if err != nil {
		return false, err
	}
	if fipsEnabled {
		return CompareFIPS(password, hash), nil
	}
	return CompareBcrypt(password, hash), nil
}

// HashBcrypt returns a "$2b$" hash, the prefix node-bcrypt writes.
func HashBcrypt(password string, saltRounds int) (string, error) {
	cost := min(max(saltRounds, bcrypt.MinCost), bcrypt.MaxCost)
	hash, err := bcrypt.GenerateFromPassword(bcryptInput(password), cost)
	if err != nil {
		return "", err
	}
	// x/crypto labels its output "$2a$"; the computation is the one "$2b$" names.
	return "$2b$" + strings.TrimPrefix(string(hash), "$2a$"), nil
}

// CompareBcrypt accepts what node-bcrypt accepts: a 60-character "$2a$" or
// "$2b$" hash. x/crypto alone would also take "$2x$"/"$2y$" and ignore
// trailing characters.
func CompareBcrypt(password, hash string) bool {
	if len(hash) != bcryptHashLength || (!strings.HasPrefix(hash, "$2a$") && !strings.HasPrefix(hash, "$2b$")) {
		return false
	}
	return bcrypt.CompareHashAndPassword([]byte(hash), bcryptInput(password)) == nil
}

func bcryptInput(password string) []byte {
	input := []byte(password)
	if len(input) > bcryptMaxPasswordBytes {
		input = input[:bcryptMaxPasswordBytes]
	}
	return input
}

// HashFIPS derives costFactor^6 PBKDF2 iterations over a random 16-byte salt.
func HashFIPS(password string, costFactor int) (string, error) {
	if password == "" {
		return "", cryptoerr.New("Invalid input, password must be a non-empty string")
	}
	if costFactor < fipsMinCostFactor || costFactor > fipsMaxCostFactor {
		return "", cryptoerr.New("Invalid cost factor, must be between 10 and 20")
	}

	salt := make([]byte, fipsSaltSize)
	// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
	_, _ = rand.Read(salt)

	derived, err := pbkdf2.Key(sha256.New, password, salt, fipsIterations(costFactor), fipsKeySize)
	if err != nil {
		return "", err
	}
	return fipsPrefix + strconv.Itoa(costFactor) + "$" + b64.Encode(slices.Concat(salt, derived)), nil
}

func CompareFIPS(password, hash string) bool {
	if !strings.HasPrefix(hash, fipsPrefix) {
		return false
	}
	parts := strings.Split(hash, "$")
	if len(parts) != 4 {
		return false
	}

	costFactor, ok := jsInteger(parts[2])
	if !ok || costFactor < fipsMinCostFactor || costFactor > fipsMaxCostFactor {
		return false
	}

	combined := b64.DecodeLenient(parts[3])
	if len(combined) != fipsSaltSize+fipsKeySize {
		return false
	}
	salt, stored := combined[:fipsSaltSize], combined[fipsSaltSize:]

	derived, err := pbkdf2.Key(sha256.New, password, salt, fipsIterations(costFactor), fipsKeySize)
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(derived, stored) == 1
}

func fipsIterations(costFactor int) int {
	iterations := 1
	for range 6 {
		iterations *= costFactor
	}
	return iterations
}

// jsInteger reads a stored cost factor as the TS backend's Number() does:
// surrounding whitespace, a leading sign, a fraction of zero, an exponent and
// the 0x/0o/0b prefixes are all accepted, so " 10", "+10", "10.0", "1e1" and
// "0xa" are the cost factor 10.
func jsInteger(text string) (int, bool) {
	text = strings.TrimFunc(text, func(r rune) bool { return (unicode.IsSpace(r) && r != '\u0085') || r == '\uFEFF' })
	if len(text) > 2 && text[0] == '0' {
		base := map[byte]int{'x': 16, 'X': 16, 'o': 8, 'O': 8, 'b': 2, 'B': 2}[text[1]]
		if base != 0 {
			value, err := strconv.ParseUint(text[2:], base, 31)
			return int(value), err == nil && !strings.Contains(text, "_")
		}
	}
	// ParseFloat also reads hex floats, underscores, "inf" and "nan", none of which Number() takes as an integer.
	if strings.ContainsFunc(text, func(r rune) bool {
		return (r < '0' || r > '9') && !strings.ContainsRune("+-.eE", r)
	}) {
		return 0, false
	}
	value, err := strconv.ParseFloat(text, 64)
	if err != nil || value != math.Trunc(value) || math.Abs(value) > 1<<31 {
		return 0, false
	}
	return int(value), true
}
