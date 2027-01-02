package cipher

import "errors"

// Algorithm is a symmetric KMS key algorithm, stored on KMS keys by this name.
type Algorithm string

const (
	AES256GCM Algorithm = "aes-256-gcm"
	AES128GCM Algorithm = "aes-128-gcm"
)

// Algorithms lists the symmetric algorithms in the order the API documents them.
var Algorithms = []Algorithm{AES256GCM, AES128GCM}

// ErrInvalidKeyLength is returned when a key is not the size its algorithm takes.
var ErrInvalidKeyLength = errors.New("Invalid key length") //nolint:staticcheck // message matches the TS backend

func (a Algorithm) keyLength() (int, error) {
	switch a {
	case AES256GCM:
		return 32, nil
	case AES128GCM:
		return 16, nil
	default:
		return 0, errors.New("unsupported symmetric key algorithm " + string(a))
	}
}

func (a Algorithm) checkKey(key []byte) error {
	length, err := a.keyLength()
	if err != nil {
		return err
	}
	if len(key) != length {
		return ErrInvalidKeyLength
	}
	return nil
}

// Encrypt returns IV (12) || ciphertext || tag (16) under a key of the algorithm's size.
func (a Algorithm) Encrypt(plaintext, key []byte) ([]byte, error) {
	if err := a.checkKey(key); err != nil {
		return nil, err
	}
	return SymmetricEncrypt(plaintext, key)
}

// Decrypt opens a blob produced by Encrypt.
func (a Algorithm) Decrypt(blob, key []byte) ([]byte, error) {
	if err := a.checkKey(key); err != nil {
		return nil, err
	}
	return SymmetricDecrypt(blob, key)
}
