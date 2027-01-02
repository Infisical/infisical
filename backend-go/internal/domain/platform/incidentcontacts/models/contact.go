// Package models holds an organization's incident contacts: the addresses its security notices go to.
package models

import (
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// emailPattern is the address shape the API has always accepted (Zod's email check).
var emailPattern = regexp.MustCompile(`(?i)^[A-Z0-9_'+\-.]*[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$`)

func isEmail(address string) bool {
	return !strings.HasPrefix(address, ".") && !strings.Contains(address, "..") && emailPattern.MatchString(address)
}

// Record is a contact as stored.
type Record struct {
	ID        uuid.UUID
	OrgID     uuid.UUID
	Email     string
	CreatedAt time.Time
	UpdatedAt time.Time
}

// Contact is one address of an organization. That an organization lists an address only once needs
// its other contacts, so the service checks it.
type Contact struct {
	record Record
}

func New(orgID uuid.UUID, email string, now time.Time) (*Contact, error) {
	normalized := strings.TrimSpace(email)
	if !isEmail(normalized) {
		return nil, errutil.BadRequest("Invalid incident contact email").WithName("Incident contact email")
	}
	return &Contact{record: Record{ID: uuid.New(), OrgID: orgID, Email: normalized, CreatedAt: now, UpdatedAt: now}}, nil
}

// Restore trusts stored data; only stores call it.
func Restore(record Record) *Contact { return &Contact{record: record} }

func (c *Contact) Record() Record   { return c.record }
func (c *Contact) ID() uuid.UUID    { return c.record.ID }
func (c *Contact) OrgID() uuid.UUID { return c.record.OrgID }
func (c *Contact) Email() string    { return c.record.Email }
