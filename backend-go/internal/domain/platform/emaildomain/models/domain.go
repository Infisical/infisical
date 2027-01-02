package models

import (
	"crypto/rand"
	"encoding/hex"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

type Status string

const (
	Pending         Status = "pending"
	Verified        Status = "verified"
	Expired         Status = "expired"
	AlreadyVerified        = "EMAIL_DOMAIN_ALREADY_VERIFIED"
)

type Record struct {
	ID, OrgID                        uuid.UUID
	Domain, Method, Code, RecordName string
	Status                           Status
	VerifiedAt                       *time.Time
	ExpiresAt, CreatedAt, UpdatedAt  time.Time
}

type Domain struct{ record Record }

func Normalize(value string) string {
	return strings.ToLower(strings.TrimFunc(value, func(r rune) bool {
		return (unicode.IsSpace(r) && r != '\u0085') || r == '\uFEFF'
	}))
}

func valid(name string) bool {
	labels := strings.Split(name, ".")
	if len(labels) < 2 || len(labels[len(labels)-1]) < 2 {
		return false
	}
	for i, label := range labels {
		if label == "" || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, c := range label {
			if c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' && i < len(labels)-1 {
				continue
			}
			return false
		}
	}
	return true
}

func NewDomain(org uuid.UUID, name string, now time.Time) (*Domain, error) {
	name = Normalize(name)
	if !valid(name) {
		return nil, errutil.BadRequest("Invalid domain format. Please provide a valid domain name (e.g., company.com).")
	}
	return newDomain(org, name, now, Pending), nil
}

func NewAdminDomain(org uuid.UUID, name string, now time.Time) *Domain {
	return newDomain(org, Normalize(name), now, Verified)
}

func newDomain(org uuid.UUID, name string, now time.Time, status Status) *Domain {
	var code [32]byte
	_, _ = rand.Read(code[:])
	r := Record{ID: uuid.New(), OrgID: org, Domain: name, Method: "dns-txt", Code: hex.EncodeToString(code[:]), RecordName: "_infisical-verification." + name,
		Status: status, CreatedAt: now, UpdatedAt: now, ExpiresAt: now.Add(7 * 24 * time.Hour)}
	if status == Verified {
		r.Method, r.Code, r.VerifiedAt, r.ExpiresAt = "admin", hex.EncodeToString(code[:16]), &now, now.Add(365*24*time.Hour)
	}
	return Restore(&r)
}

func Restore(r *Record) *Domain {
	d := Domain{record: *r}
	if r.VerifiedAt != nil {
		timestamp := *r.VerifiedAt
		d.record.VerifiedAt = &timestamp
	}
	return &d
}
func (d *Domain) Record() Record {
	r := d.record
	if r.VerifiedAt != nil {
		timestamp := *r.VerifiedAt
		r.VerifiedAt = &timestamp
	}
	return r
}
func (d *Domain) Name() string       { return d.record.Domain }
func (d *Domain) OrgID() uuid.UUID   { return d.record.OrgID }
func (d *Domain) IsVerified() bool   { return d.record.Status == Verified }
func (d *Domain) RecordName() string { return d.record.RecordName }
func (d *Domain) TXT() string        { return "infisical-domain-verification=" + d.record.Code }

func VerificationExpired() error {
	return errutil.BadRequest("Verification code has expired. Please create a new domain verification request.").WithName("EMAIL_DOMAIN_VERIFICATION_EXPIRED")
}

func (d *Domain) StartVerification(now time.Time) (bool, error) {
	switch d.record.Status {
	case Verified:
		return false, errutil.Conflict("Email domain '%s' is already verified.", d.Name())
	case Expired:
		return false, VerificationExpired()
	case Pending:
		if d.record.ExpiresAt.Before(now) {
			d.record.Status = Expired
			return false, nil
		}
	}
	return true, nil
}

func (d *Domain) Confirm(txt []string, now time.Time) error {
	if !slices.Contains(txt, d.TXT()) {
		return errutil.BadRequest("DNS TXT record not found or value does not match. Expected a TXT record at %s with value: %s", d.RecordName(), d.TXT()).WithName("EMAIL_DOMAIN_DNS_RECORD_MISMATCH")
	}
	d.record.Status, d.record.VerifiedAt = Verified, &now
	return nil
}

func AssertUnverified(existing []*Domain) error {
	for _, d := range existing {
		if d.IsVerified() {
			return errutil.BadRequest("This domain is already verified by an organization.")
		}
	}
	return nil
}
func AssertClaimable(org uuid.UUID, existing []*Domain) error {
	if err := AssertUnverified(existing); err != nil {
		return err
	}
	for _, d := range existing {
		if d.OrgID() == org {
			return errutil.BadRequest("This domain is already pending verification or has expired.")
		}
	}
	return nil
}
