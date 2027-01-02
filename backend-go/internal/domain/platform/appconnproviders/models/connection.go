// Package models holds the stored app connection as the provider lookups see it: which system it is
// for, where it lives (organization or project) and its encrypted credentials.
// Spec: backend/src/domains/platform/app-connections/ce/models/app-connection.ts.
package models

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

// Record is the stored shape of a connection, exchanged with stores.
type Record struct {
	ID                   uuid.UUID
	Name                 string
	App                  App
	Method               string
	OrgID                uuid.UUID
	ProjectID            *string
	GatewayID            *uuid.UUID
	GatewayPoolID        *uuid.UUID
	EncryptedCredentials []byte
	Description          *string
	Version              int
	CreatedAt            time.Time
	UpdatedAt            time.Time
	PlatformManaged      *bool
	AutoRotation         bool
	Project              *Project
}

type Project struct {
	ID   string
	Name string
	Type string
	Slug string
}

type Connection struct {
	rec Record
}

type Changes struct {
	Name                 *string
	Description          **string
	EncryptedCredentials []byte
}

// Restore rebuilds a connection from stored data without validating it.
func Restore(rec Record) *Connection { return &Connection{rec: rec} }

func (c *Connection) Record() Record { return c.rec }

func (c *Connection) ID() uuid.UUID { return c.rec.ID }

func (c *Connection) App() App { return c.rec.App }

func (c *Connection) OrgID() uuid.UUID { return c.rec.OrgID }

// ProjectID is nil for a connection that belongs to the organization.
func (c *Connection) ProjectID() *string { return c.rec.ProjectID }

func (c *Connection) EncryptedCredentials() []byte { return c.rec.EncryptedCredentials }

// IsVisibleIn reports whether an actor of the organization may learn the connection exists.
func (c *Connection) IsVisibleIn(orgID uuid.UUID) bool { return c.rec.OrgID == orgID }

// IsFor reports whether the connection's provider is one of the allowed ones.
func (c *Connection) IsFor(allowed []App) bool {
	for _, app := range allowed {
		if c.rec.App == app {
			return true
		}
	}
	return false
}

// CredentialsHash identifies the stored credentials without revealing them.
func (c *Connection) CredentialsHash() string {
	return HashEncryptedCredentials(c.rec.EncryptedCredentials)
}

func HashEncryptedCredentials(encrypted []byte) string {
	sum := sha256.Sum256(encrypted)
	return hex.EncodeToString(sum[:])
}

// Revealed is a connection with its credentials decrypted, handed to a provider client.
type Revealed struct {
	ID              uuid.UUID
	Name            string
	App             App
	Method          string
	OrgID           uuid.UUID
	ProjectID       *string
	GatewayID       *uuid.UUID
	GatewayPoolID   *uuid.UUID
	Credentials     json.RawMessage
	CredentialsHash string
}

// Reveal pairs the connection with its decrypted credentials.
func (c *Connection) Reveal(credentials json.RawMessage) *Revealed {
	return &Revealed{
		ID: c.rec.ID, Name: c.rec.Name, App: c.rec.App, Method: c.rec.Method, OrgID: c.rec.OrgID,
		ProjectID: c.rec.ProjectID, GatewayID: c.rec.GatewayID, GatewayPoolID: c.rec.GatewayPoolID,
		Credentials: credentials, CredentialsHash: c.CredentialsHash(),
	}
}

// UsesGateway reports whether requests for the connection must be tunneled through a gateway.
func (r *Revealed) UsesGateway() bool { return r.GatewayID != nil || r.GatewayPoolID != nil }
