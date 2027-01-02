package models

import (
	"encoding/json"
	"strings"
	"unicode/utf8"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	SlotLabelMaxLength     = 128
	PinMaxLength           = 512
	KeyNamePrefixMaxLength = 64

	keyLabelMaxLength = 128
	keyLabelMaxBytes  = 256
)

// Credentials is the PKCS#11 login for the connector's slot.
type Credentials struct {
	SlotLabel     string
	Pin           string
	KeyNamePrefix *string
}

// CredentialsPatch is the part of the login an update replaces; nil fields keep their value.
type CredentialsPatch struct {
	SlotLabel     *string
	Pin           *string
	KeyNamePrefix *string
}

func NewCredentials(slotLabel, pin string, keyNamePrefix *string) (Credentials, error) {
	c := Credentials{SlotLabel: slotLabel, Pin: pin, KeyNamePrefix: keyNamePrefix}
	switch {
	case !lengthWithin(slotLabel, SlotLabelMaxLength):
		return c, errutil.BadRequest("Invalid credentials: slotLabel must be between 1 and %d characters", SlotLabelMaxLength)
	case !lengthWithin(pin, PinMaxLength):
		return c, errutil.BadRequest("Invalid credentials: pin must be between 1 and %d characters", PinMaxLength)
	case keyNamePrefix != nil && !lengthWithin(*keyNamePrefix, KeyNamePrefixMaxLength):
		return c, errutil.BadRequest("Invalid credentials: keyNamePrefix must be between 1 and %d characters", KeyNamePrefixMaxLength)
	}
	return c, nil
}

// lengthWithin counts UTF-16 code units, which is what the TS length limits count.
func lengthWithin(value string, limit int) bool {
	units := 0
	for _, r := range value {
		units++
		if r > 0xFFFF {
			units++
		}
	}
	return units >= 1 && units <= limit
}

// With applies a patch and validates the result.
func (c Credentials) With(patch CredentialsPatch) (Credentials, error) {
	if patch.SlotLabel != nil {
		c.SlotLabel = *patch.SlotLabel
	}
	if patch.Pin != nil {
		c.Pin = *patch.Pin
	}
	if patch.KeyNamePrefix != nil {
		c.KeyNamePrefix = patch.KeyNamePrefix
	}
	return NewCredentials(c.SlotLabel, c.Pin, c.KeyNamePrefix)
}

// storedCredentials is the JSON document that is encrypted into hsm_connectors."encryptedCredentials".
type storedCredentials struct {
	SlotLabel     string  `json:"slotLabel"`
	Pin           string  `json:"pin"`
	KeyNamePrefix *string `json:"keyNamePrefix,omitempty"`
}

// Plaintext is the document to encrypt with the project's data key.
func (c Credentials) Plaintext() ([]byte, error) {
	return json.Marshal(storedCredentials{SlotLabel: c.SlotLabel, Pin: c.Pin, KeyNamePrefix: c.KeyNamePrefix})
}

// CredentialsFromPlaintext reads a decrypted credentials document.
func CredentialsFromPlaintext(plaintext []byte) (Credentials, error) {
	var stored storedCredentials
	if err := json.Unmarshal(plaintext, &stored); err != nil {
		return Credentials{}, errutil.InternalServer("Failed to read the HSM Connector credentials").WithErrf("models.CredentialsFromPlaintext: %w", err)
	}
	return NewCredentials(stored.SlotLabel, stored.Pin, stored.KeyNamePrefix)
}

// KeyLabel is a PKCS#11 CKA_LABEL to look keys up by.
type KeyLabel string

func NewKeyLabel(value string) (KeyLabel, error) {
	value = strings.TrimSpace(value)
	switch {
	case value == "":
		return "", errutil.Invalid("String must contain at least 1 character(s)", "label")
	case utf8.RuneCountInString(value) > keyLabelMaxLength:
		return "", errutil.Invalid("String must contain at most 128 character(s)", "label")
	case len(value) > keyLabelMaxBytes:
		return "", errutil.Invalid("Key label must be at most 256 bytes", "label")
	}
	return KeyLabel(value), nil
}
