package models

import (
	"crypto/rand"
	"math/big"
	"slices"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

const recoveryCodesPerSet = 10

type RecoveryCodeRecord struct {
	ID                     string
	UserID                 string
	EncryptedRecoveryCodes []byte
}

// RecoveryCodeSet is a user's one-time recovery codes. The codes live encrypted; a fresh set replaces the old one.
type RecoveryCodeSet struct{ rec RecoveryCodeRecord }

func RestoreRecoveryCodes(rec RecoveryCodeRecord) *RecoveryCodeSet { return &RecoveryCodeSet{rec: rec} }

func (s *RecoveryCodeSet) Record() RecoveryCodeRecord { return s.rec }

// GenerateRecoveryCodes returns a new set and its codes in the clear, to show the user once.
func GenerateRecoveryCodes(userID string, cipher Cipher) (*RecoveryCodeSet, []string, error) {
	codes := make([]string, recoveryCodesPerSet)
	// Eight digits, from 10^7 up to but excluding 10^8 - 1, as crypto.randomInt(10 ** 7, 10 ** 8 - 1) does.
	span := big.NewInt(89_999_999)
	for i := range codes {
		n, err := rand.Int(rand.Reader, span)
		if err != nil {
			return nil, nil, errutil.InternalServer("Failed to generate recovery codes").WithErr(err)
		}
		codes[i] = new(big.Int).Add(n, big.NewInt(10_000_000)).String()
	}
	set := &RecoveryCodeSet{rec: RecoveryCodeRecord{UserID: userID}}
	if err := set.seal(codes, cipher); err != nil {
		return nil, nil, err
	}
	return set, codes, nil
}

func (s *RecoveryCodeSet) seal(codes []string, cipher Cipher) error {
	encrypted, err := cipher.EncryptWithRootKey([]byte(strings.Join(codes, ",")))
	if err != nil {
		return errutil.InternalServer("Failed to encrypt recovery codes").WithErr(err)
	}
	s.rec.EncryptedRecoveryCodes = encrypted
	return nil
}

func (s *RecoveryCodeSet) Codes(cipher Cipher) ([]string, error) {
	plain, err := cipher.DecryptWithRootKey(s.rec.EncryptedRecoveryCodes)
	if err != nil {
		return nil, errutil.InternalServer("Failed to decrypt recovery codes").WithErr(err)
	}
	return slices.DeleteFunc(strings.Split(string(plain), ","), func(code string) bool { return code == "" }), nil
}

// Consume spends one code; a code not in the set is refused.
func (s *RecoveryCodeSet) Consume(code string, cipher Cipher) error {
	codes, err := s.Codes(cipher)
	if err != nil {
		return err
	}
	remaining := slices.DeleteFunc(slices.Clone(codes), func(candidate string) bool { return candidate == code })
	if len(remaining) == len(codes) {
		return errutil.Forbidden("Invalid recovery code")
	}
	return s.seal(remaining, cipher)
}
