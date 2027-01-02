// Package models holds the service token: a project-scoped credential bound to environments and
// secret paths, created by a user and presented as "st.<id>.<secret>".
package models

import (
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Permission is what a service token may do inside its scopes.
type Permission string

const (
	PermissionRead  Permission = "read"
	PermissionWrite Permission = "write"
)

// Scope is one environment and secret path glob a token reaches.
type Scope struct {
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
}

// Record is a token as stored.
type Record struct {
	ID                     string
	Name                   string
	Scopes                 []Scope
	Permissions            []Permission
	LastUsed               *time.Time
	ExpiresAt              *time.Time
	SecretHash             string
	EncryptedKey           *string
	IV                     *string
	Tag                    *string
	CreatedAt              time.Time
	UpdatedAt              time.Time
	CreatedBy              string
	ProjectID              string
	ExpiryNotificationSent *bool
}

type Token struct{ r Record }

type NewInput struct {
	Name         string
	ProjectID    string
	CreatedBy    string
	Scopes       []Scope
	Permissions  []Permission
	SecretHash   string
	EncryptedKey string
	IV           string
	Tag          string
	// ExpiresInSeconds of zero means the token never expires.
	ExpiresInSeconds float64
}

func New(in NewInput, now time.Time) (*Token, error) {
	if len(in.Scopes) == 0 {
		return nil, errutil.BadRequest("A service token needs at least one scope")
	}
	for _, permission := range in.Permissions {
		if permission != PermissionRead && permission != PermissionWrite {
			return nil, errutil.BadRequest("Invalid service token permission '%s'", permission)
		}
	}
	record := Record{
		ID: uuid.NewString(), Name: in.Name, Scopes: slices.Clone(in.Scopes), Permissions: slices.Clone(in.Permissions),
		SecretHash: in.SecretHash, EncryptedKey: &in.EncryptedKey, IV: &in.IV, Tag: &in.Tag,
		CreatedAt: now, UpdatedAt: now, CreatedBy: in.CreatedBy, ProjectID: in.ProjectID,
	}
	if in.ExpiresInSeconds != 0 {
		expiresAt := now.Add(time.Duration(in.ExpiresInSeconds * float64(time.Second)))
		record.ExpiresAt = &expiresAt
	}
	return &Token{r: record}, nil
}

func Restore(r Record) *Token { return &Token{r: r} }

func (t *Token) ID() string        { return t.r.ID }
func (t *Token) Name() string      { return t.r.Name }
func (t *Token) ProjectID() string { return t.r.ProjectID }
func (t *Token) CreatedBy() string { return t.r.CreatedBy }
func (t *Token) Scopes() []Scope   { return slices.Clone(t.r.Scopes) }
func (t *Token) Record() Record    { return t.r }

// Bearer is the credential handed out once, at creation.
func (t *Token) Bearer(secret string) string { return fmt.Sprintf("st.%s.%s", t.r.ID, secret) }

func (t *Token) CanRead() bool  { return slices.Contains(t.r.Permissions, PermissionRead) }
func (t *Token) CanWrite() bool { return slices.Contains(t.r.Permissions, PermissionWrite) }

// SetSecretHash stores the hash of the secret half of the bearer token.
func (t *Token) SetSecretHash(hash string) { t.r.SecretHash = hash }
