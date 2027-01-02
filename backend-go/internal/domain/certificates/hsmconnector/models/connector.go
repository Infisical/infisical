// Package models holds the HSM connector: a named route to an HSM slot behind an Infisical gateway (or a
// gateway pool), plus the PKCS#11 login for that slot. The login is stored encrypted with the project's data key,
// so the model carries the ciphertext and Credentials is a separate value the service decrypts when it needs it.
// Spec: backend/src/services/hsm-connector.
package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	NameMaxLength        = 32
	DescriptionMaxLength = 256
)

type Connector struct {
	id                   uuid.UUID
	name                 string
	description          *string
	projectID            string
	gatewayID            *uuid.UUID
	gatewayPoolID        *uuid.UUID
	encryptedCredentials []byte
	createdAt            time.Time
	updatedAt            time.Time
}

// Record is the stored shape of a Connector.
type Record struct {
	ID                   uuid.UUID
	Name                 string
	Description          *string
	ProjectID            string
	GatewayID            *uuid.UUID
	GatewayPoolID        *uuid.UUID
	EncryptedCredentials []byte
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

type NewInput struct {
	Name                 string
	Description          *string
	ProjectID            string
	GatewayID            *uuid.UUID
	GatewayPoolID        *uuid.UUID
	EncryptedCredentials []byte
}

// CheckRoute is the rule that a connector reaches its HSM through one gateway or one pool, never both or neither.
func CheckRoute(gatewayID, gatewayPoolID *uuid.UUID) bool {
	return (gatewayID == nil) != (gatewayPoolID == nil)
}

func New(in NewInput) (*Connector, error) {
	if !CheckRoute(in.GatewayID, in.GatewayPoolID) {
		return nil, errutil.BadRequest("Exactly one of gatewayId or gatewayPoolId must be set.")
	}
	return &Connector{
		id: uuid.New(), name: in.Name, description: in.Description, projectID: in.ProjectID,
		gatewayID: in.GatewayID, gatewayPoolID: in.GatewayPoolID, encryptedCredentials: in.EncryptedCredentials,
	}, nil
}

// Restore rebuilds a stored connector without validating it. Only stores call it.
func Restore(r Record) *Connector {
	return &Connector{
		id: r.ID, name: r.Name, description: r.Description, projectID: r.ProjectID, gatewayID: r.GatewayID,
		gatewayPoolID: r.GatewayPoolID, encryptedCredentials: r.EncryptedCredentials,
		createdAt: r.CreatedAt, updatedAt: r.UpdatedAt,
	}
}

func (c *Connector) Record() Record {
	return Record{
		ID: c.id, Name: c.name, Description: c.description, ProjectID: c.projectID, GatewayID: c.gatewayID,
		GatewayPoolID: c.gatewayPoolID, EncryptedCredentials: c.encryptedCredentials,
		CreatedAt: c.createdAt, UpdatedAt: c.updatedAt,
	}
}

func (c *Connector) ID() uuid.UUID                { return c.id }
func (c *Connector) Name() string                 { return c.name }
func (c *Connector) ProjectID() string            { return c.projectID }
func (c *Connector) GatewayID() *uuid.UUID        { return c.gatewayID }
func (c *Connector) GatewayPoolID() *uuid.UUID    { return c.gatewayPoolID }
func (c *Connector) EncryptedCredentials() []byte { return c.encryptedCredentials }

// BelongsTo reports whether the connector lives in the project.
func (c *Connector) BelongsTo(projectID string) bool { return c.projectID == projectID }

// RouteAfter is the route an update asks for: naming a gateway drops the pool and naming a pool drops the
// gateway; naming neither keeps the current route.
func (c *Connector) RouteAfter(gatewayID, gatewayPoolID *uuid.UUID) (nextGatewayID, nextPoolID *uuid.UUID) {
	nextGatewayID, nextPoolID = c.gatewayID, c.gatewayPoolID
	if gatewayID != nil {
		nextGatewayID, nextPoolID = gatewayID, nil
	}
	if gatewayPoolID != nil {
		nextGatewayID, nextPoolID = nil, gatewayPoolID
	}
	return nextGatewayID, nextPoolID
}

// RoutesThrough reports whether the connector already uses exactly this gateway or pool.
func (c *Connector) RoutesThrough(gatewayID, gatewayPoolID *uuid.UUID) bool {
	return sameID(c.gatewayID, gatewayID) && sameID(c.gatewayPoolID, gatewayPoolID)
}

func sameID(a, b *uuid.UUID) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// Reroute points the connector at another gateway or pool.
func (c *Connector) Reroute(gatewayID, gatewayPoolID *uuid.UUID) error {
	if !CheckRoute(gatewayID, gatewayPoolID) {
		return errutil.BadRequest("Exactly one of gatewayId or gatewayPoolId must be set after update.")
	}
	c.gatewayID, c.gatewayPoolID = gatewayID, gatewayPoolID
	return nil
}

func (c *Connector) Rename(name string)            { c.name = name }
func (c *Connector) Describe(description string)   { c.description = &description }
func (c *Connector) ReplaceCredentials(enc []byte) { c.encryptedCredentials = enc }
