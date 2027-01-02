// Package models holds the EST enrollment targets: a certificate profile (EST v3), a profile bound to a PKI
// application, or a legacy certificate template (EST v1), each with the passphrase that guards it.
package models

import (
	"encoding/base64"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/crypto/password"
	"github.com/infisical/api/internal/platform/errutil"
)

// Config is an EST enrollment configuration.
type Config struct {
	enabled                    bool
	hashedPassphrase           string
	disableBootstrapValidation bool
	encryptedCAChain           []byte
}

type ConfigRecord struct {
	Enabled                    bool
	HashedPassphrase           string
	DisableBootstrapValidation bool
	EncryptedCAChain           []byte
}

func RestoreConfig(r ConfigRecord) *Config {
	return &Config{
		enabled: r.Enabled, hashedPassphrase: r.HashedPassphrase,
		disableBootstrapValidation: r.DisableBootstrapValidation, encryptedCAChain: r.EncryptedCAChain,
	}
}

func (c *Config) Enabled() bool                    { return c.enabled }
func (c *Config) DisableBootstrapValidation() bool { return c.disableBootstrapValidation }
func (c *Config) EncryptedCAChain() []byte         { return c.encryptedCAChain }

// Authenticate checks an HTTP Basic authorization header against the passphrase. Only the password
// counts: EST clients send any username.
func (c *Config) Authenticate(authorization string) error {
	if !c.enabled {
		return errutil.BadRequest("EST is disabled")
	}
	fields := strings.Split(authorization, " ")
	rawCredential := fields[len(fields)-1]
	if rawCredential == "" {
		return errutil.Unauthorized("Missing HTTP credentials")
	}
	credential, err := decodeBase64Loose(rawCredential)
	if err != nil {
		return errutil.Unauthorized("Invalid credentials")
	}
	parts := strings.Split(string(credential), ":")
	secret := parts[len(parts)-1]
	if secret == "" {
		return errutil.BadRequest("No password provided")
	}
	if !password.CompareBcrypt(secret, c.hashedPassphrase) {
		return errutil.Unauthorized("Invalid credentials")
	}
	return nil
}

// decodeBase64Loose accepts what the browser atob accepts: standard alphabet, optional padding.
func decodeBase64Loose(s string) ([]byte, error) {
	return base64.RawStdEncoding.DecodeString(strings.TrimRight(s, "="))
}

// TargetKind says which EST generation serves a target.
type TargetKind string

const (
	TargetProfile  TargetKind = "profile"
	TargetTemplate TargetKind = "template"
)

// Target is what an EST request enrolls against, with the configuration that guards it.
type Target struct {
	Kind          TargetKind
	ID            uuid.UUID
	ApplicationID *uuid.UUID
	ProjectID     string
	// CaID is the CA that signs for the target; nil for a self-signed profile.
	CaID           *uuid.UUID
	EnrollmentType string
	Config         *Config
}

const enrollmentTypeEST = "est"

// CheckProfileEnrollment applies the checks the EST v3 service runs on a profile target before it touches the
// CA: an unbound profile must enroll over EST, and self-signed profiles cannot serve EST.
func (t *Target) CheckProfileEnrollment() error {
	if t.ApplicationID == nil && t.EnrollmentType != enrollmentTypeEST {
		return errutil.BadRequest("Profile is not configured for EST enrollment")
	}
	if t.CaID == nil {
		return errutil.BadRequest("Self-signed certificates are not supported for EST enrollment")
	}
	return nil
}

// Profile is a certificate profile with its directly attached EST configuration, if any.
type Profile struct {
	ID             uuid.UUID
	ProjectID      string
	CaID           *uuid.UUID
	EnrollmentType string
	Config         *Config
}

// ESTTarget returns the profile as an EST target, or nil when the profile does not enroll over EST.
func (p *Profile) ESTTarget() *Target {
	if p.EnrollmentType != enrollmentTypeEST || p.Config == nil {
		return nil
	}
	return &Target{Kind: TargetProfile, ID: p.ID, ProjectID: p.ProjectID, CaID: p.CaID, EnrollmentType: p.EnrollmentType, Config: p.Config}
}

// ApplicationBinding is a profile attached to a PKI application, with the binding's own EST configuration.
type ApplicationBinding struct {
	ConfigID *uuid.UUID
	Config   *Config
}

// Template is a legacy certificate template with its EST configuration, if any.
type Template struct {
	ID        uuid.UUID
	ProjectID string
	CaID      uuid.UUID
	Config    *Config
}

func (t *Template) ESTTarget() *Target {
	if t.Config == nil {
		return nil
	}
	caID := t.CaID
	return &Target{Kind: TargetTemplate, ID: t.ID, ProjectID: t.ProjectID, CaID: &caID, Config: t.Config}
}
