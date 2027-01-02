package policy

import (
	"bytes"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"time"
)

type LicenseType string

const (
	LicenseTypeOffline LicenseType = "offline"
	LicenseTypeOnline  LicenseType = "online"
)

// LicenseKeyConfig is the license key the instance was started with, if it has a usable one.
type LicenseKeyConfig struct {
	IsValid    bool
	LicenseKey string
	Type       LicenseType
}

// ReadLicenseKeyConfig prefers LICENSE_KEY, which may hold either kind of key. LICENSE_KEY_OFFLINE
// only counts when it holds an offline key.
func ReadLicenseKeyConfig(licenseKey, offlineLicenseKey string) LicenseKeyConfig {
	if licenseKey != "" {
		if isOfflineKey(licenseKey) {
			return LicenseKeyConfig{IsValid: true, LicenseKey: licenseKey, Type: LicenseTypeOffline}
		}
		return LicenseKeyConfig{IsValid: true, LicenseKey: licenseKey, Type: LicenseTypeOnline}
	}
	if offlineLicenseKey != "" && isOfflineKey(offlineLicenseKey) {
		return LicenseKeyConfig{IsValid: true, LicenseKey: offlineLicenseKey, Type: LicenseTypeOffline}
	}
	return LicenseKeyConfig{}
}

func (c LicenseKeyConfig) IsOffline() bool { return c.IsValid && c.Type == LicenseTypeOffline }

func (c LicenseKeyConfig) IsOnline() bool { return c.IsValid && c.Type == LicenseTypeOnline }

// offlineLicenseContents is the base64-encoded JSON an offline key carries.
type offlineLicenseContents struct {
	License   json.RawMessage `json:"license"`
	Signature *string         `json:"signature"`
}

type offlineLicense struct {
	LicenseID    string          `json:"licenseId"`
	TerminatesAt *string         `json:"terminatesAt"`
	Version      *float64        `json:"version"`
	Features     map[string]any  `json:"features"`
	Entitlements json.RawMessage `json:"entitlements"`
}

func decodeOfflineKey(licenseKey string) (*offlineLicenseContents, error) {
	decoded, err := decodeBase64Lenient(licenseKey)
	if err != nil {
		return nil, err
	}
	var contents offlineLicenseContents
	if err := json.Unmarshal(decoded, &contents); err != nil {
		return nil, err
	}
	return &contents, nil
}

func isOfflineKey(licenseKey string) bool {
	contents, err := decodeOfflineKey(licenseKey)
	return err == nil && contents.Signature != nil && contents.License != nil
}

// Node's base64 decoder accepts unpadded and URL-safe input, and license keys are pasted by hand.
func decodeBase64Lenient(value string) ([]byte, error) {
	for _, encoding := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if decoded, err := encoding.DecodeString(value); err == nil {
			return decoded, nil
		}
	}
	return nil, errors.New("not base64")
}

//go:embed keys/license_public_key.pem
var licensePublicKeyPEM []byte

// verifyOfflineLicense checks the RSA-SHA256 signature over the license JSON as the issuer
// serialized it: compact, in the key order it was written.
func verifyOfflineLicense(license json.RawMessage, signatureBase64 string, publicKey *rsa.PublicKey) error {
	var signed bytes.Buffer
	if err := json.Compact(&signed, license); err != nil {
		return fmt.Errorf("policy.verifyOfflineLicense: %w", err)
	}
	signature, err := decodeBase64Lenient(signatureBase64)
	if err != nil {
		return fmt.Errorf("policy.verifyOfflineLicense: signature: %w", err)
	}
	digest := sha256.Sum256(signed.Bytes())
	if err := rsa.VerifyPKCS1v15(publicKey, crypto.SHA256, digest[:], signature); err != nil {
		return fmt.Errorf("policy.verifyOfflineLicense: %w", err)
	}
	return nil
}

func parseLicensePublicKey(pemBytes []byte) (*rsa.PublicKey, error) {
	block, _ := pem.Decode(pemBytes)
	if block == nil {
		return nil, errors.New("policy.parseLicensePublicKey: no PEM block")
	}
	publicKey, err := x509.ParsePKCS1PublicKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("policy.parseLicensePublicKey: %w", err)
	}
	return publicKey, nil
}

// hasTerminated reads the date as JavaScript's Date does: a value it cannot parse never expires.
func hasTerminated(terminatesAt *string, now time.Time) bool {
	if terminatesAt == nil || *terminatesAt == "" {
		return false
	}
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999", "2006-01-02"} {
		if parsed, err := time.Parse(layout, *terminatesAt); err == nil {
			return parsed.Before(now)
		}
	}
	return false
}
