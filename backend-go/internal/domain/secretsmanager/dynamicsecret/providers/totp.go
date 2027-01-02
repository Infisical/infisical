package providers

import (
	"context"
	"crypto/hmac"
	"crypto/sha1" //nolint:gosec // RFC 6238 TOTP default
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base32"
	"encoding/binary"
	"errors"
	"fmt"
	"hash"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

// Totp returns codes from a shared TOTP secret; there is nothing to revoke.
type Totp struct {
	Now func() time.Time
}

type totpConfig struct {
	secret    string
	period    int
	digits    int
	algorithm string
}

var whitespace = regexp.MustCompile(`\s+`)

func (t Totp) ValidateInputs(_ context.Context, in Inputs, _ ValidateMeta) (Inputs, error) {
	switch str(in, "configType") {
	case "url":
		raw := strings.TrimSpace(str(in, "url"))
		u, err := url.Parse(raw)
		if raw == "" || err != nil || u.Scheme == "" {
			return nil, errutil.Invalid("Invalid url", "url")
		}
		if u.Query().Get("secret") == "" {
			return nil, errutil.Invalid("OTP URL must contain secret field", "url")
		}
		return Inputs{"configType": "url", "url": raw}, nil
	case "manual":
		secret := whitespace.ReplaceAllString(strings.TrimSpace(str(in, "secret")), "")
		if secret == "" {
			return nil, errutil.Invalid("String must contain at least 1 character(s)", "secret")
		}
		out := Inputs{"configType": "manual", "secret": secret}
		for _, key := range []string{"period", "digits"} {
			if v, ok := in[key]; ok && v != nil {
				n, isNum := num(in, key)
				if !isNum {
					return nil, errutil.Invalid("Expected number", key)
				}
				out[key] = n
			}
		}
		if alg, ok := in["algorithm"]; ok && alg != nil {
			switch alg {
			case "sha1", "sha256", "sha512":
				out["algorithm"] = alg
			default:
				return nil, errutil.Invalid("Invalid enum value. Expected 'sha1' | 'sha256' | 'sha512'", "algorithm")
			}
		}
		return out, nil
	default:
		return nil, errutil.Invalid("Invalid discriminator value. Expected 'url' | 'manual'", "configType")
	}
}

func (t Totp) ValidateConnection(ctx context.Context, in Inputs, projectID string) error {
	if _, err := t.ValidateInputs(ctx, in, ValidateMeta{ProjectID: projectID}); err != nil {
		return connectFailed(err)
	}
	return nil
}

func (t Totp) config(in Inputs) totpConfig {
	cfg := totpConfig{period: 30, digits: 6, algorithm: "sha1"}
	if str(in, "configType") == "url" {
		u, _ := url.Parse(str(in, "url"))
		q := u.Query()
		cfg.secret = q.Get("secret")
		if p, err := strconv.Atoi(q.Get("period")); err == nil && p != 0 {
			cfg.period = p
		}
		if d, err := strconv.Atoi(q.Get("digits")); err == nil && d != 0 {
			cfg.digits = d
		}
		if a := q.Get("algorithm"); a != "" {
			cfg.algorithm = strings.ToLower(a)
		}
		return cfg
	}
	cfg.secret = str(in, "secret")
	if p, ok := num(in, "period"); ok && p != 0 {
		cfg.period = int(p)
	}
	if d, ok := num(in, "digits"); ok && d != 0 {
		cfg.digits = int(d)
	}
	if a, ok := optStr(in, "algorithm"); ok {
		cfg.algorithm = a
	}
	return cfg
}

func (t Totp) Create(ctx context.Context, req CreateRequest) (*Issued, error) {
	if _, err := t.ValidateInputs(ctx, req.Inputs, ValidateMeta{ProjectID: req.ProjectID}); err != nil {
		return nil, createFailed(err)
	}
	now := time.Now()
	if t.Now != nil {
		now = t.Now()
	}
	cfg := t.config(req.Inputs)
	code, err := totpCode(cfg, now)
	if err != nil {
		return nil, createFailed(err)
	}
	remaining := cfg.period - int(now.Unix()%int64(cfg.period))
	return &Issued{
		EntityID: randomString(alphaNumeric, 32),
		Data:     map[string]any{"TOTP": code, "TIME_REMAINING": remaining},
	}, nil
}

func totpCode(cfg totpConfig, now time.Time) (string, error) {
	key, err := decodeBase32(cfg.secret)
	if err != nil {
		return "", err
	}
	var newHash func() hash.Hash
	switch cfg.algorithm {
	case "sha1":
		newHash = sha1.New
	case "sha256":
		newHash = sha256.New
	case "sha512":
		newHash = sha512.New
	default:
		return "", fmt.Errorf("unsupported algorithm %q", cfg.algorithm)
	}
	if cfg.digits < 1 || cfg.digits > 10 || cfg.period < 1 {
		return "", errors.New("invalid TOTP options")
	}
	var counter [8]byte
	binary.BigEndian.PutUint64(counter[:], uint64(now.Unix()/int64(cfg.period)))
	mac := hmac.New(newHash, key)
	mac.Write(counter[:])
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 0x0f
	value := binary.BigEndian.Uint32(sum[offset:offset+4]) & 0x7fffffff
	code := int64(value) % int64(math.Pow10(cfg.digits))
	return fmt.Sprintf("%0*d", cfg.digits, code), nil
}

func decodeBase32(secret string) ([]byte, error) {
	cleaned := strings.ToUpper(strings.TrimRight(strings.ReplaceAll(secret, " ", ""), "="))
	return base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(cleaned)
}

func (Totp) Revoke(_ context.Context, req RevokeRequest) (string, error) { return req.EntityID, nil }

func (Totp) Renew(_ context.Context, _ Inputs, entityID string, _ time.Time, _ string) (string, error) {
	return entityID, nil
}

func (Totp) PersistedLeaseFields() []string { return nil }
