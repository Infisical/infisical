// Package models holds the KMIP concepts: the clients a project registers, the certificates issued to
// them, the per-organization certificate authorities, and the server certificates issued from those.
//
// KMIP clients never talk to Infisical directly. A KMIP server terminates their mTLS connection and
// relays each operation with the client's identity in headers, so a client's permissions (the KMIP
// operations it may perform) are the only authorization the client itself carries.
package models

import (
	"slices"
	"time"

	"github.com/google/uuid"
)

// Permission is a KMIP operation a client may perform (KmipPermission).
type Permission string

const (
	PermissionCreate        Permission = "create"
	PermissionLocate        Permission = "locate"
	PermissionCheck         Permission = "check"
	PermissionGet           Permission = "get"
	PermissionGetAttributes Permission = "get-attributes"
	PermissionActivate      Permission = "activate"
	PermissionRevoke        Permission = "revoke"
	PermissionDestroy       Permission = "destroy"
	PermissionRegister      Permission = "register"
)

// Permissions lists every permission in API enum order.
var Permissions = []Permission{
	PermissionCreate, PermissionLocate, PermissionCheck, PermissionGet, PermissionGetAttributes,
	PermissionActivate, PermissionRevoke, PermissionDestroy, PermissionRegister,
}

func (p Permission) Valid() bool { return slices.Contains(Permissions, p) }

// Client is a KMIP client registered in a KMS project.
type Client struct {
	ID          uuid.UUID
	Name        string
	Description *string
	// Permissions is nil when the column is NULL; such a client may perform nothing.
	Permissions []Permission
	ProjectID   string
}

// May reports whether the client was granted the KMIP operation.
func (c *Client) May(p Permission) bool { return slices.Contains(c.Permissions, p) }

// ClientInOrg is a client together with the organization that owns its project.
type ClientInOrg struct {
	Client
	OrgID uuid.UUID
}

// ClientCertificate records a certificate issued to a client. Only the serial is kept, not the body.
type ClientCertificate struct {
	ID           uuid.UUID
	ClientID     uuid.UUID
	SerialNumber string
	KeyAlgorithm KeyAlgorithm
	IssuedAt     time.Time
	Expiration   time.Time
}

// IssuedTo reports whether the certificate belongs to the client.
func (c *ClientCertificate) IssuedTo(clientID uuid.UUID) bool { return c.ClientID == clientID }

func (c *ClientCertificate) ExpiredAt(now time.Time) bool { return c.Expiration.Before(now) }

// ServerCertificate records a certificate issued to a KMIP server of an organization.
type ServerCertificate struct {
	ID                   uuid.UUID
	OrgID                uuid.UUID
	CommonName           string
	AltNames             string
	SerialNumber         string
	KeyAlgorithm         KeyAlgorithm
	IssuedAt             time.Time
	Expiration           time.Time
	EncryptedCertificate []byte
	EncryptedChain       []byte
}

// ClientOrderBy is the column a client list is sorted by.
type ClientOrderBy string

const ClientOrderByName ClientOrderBy = "name"

// ClientListQuery selects one page of a project's clients. A zero Limit returns every client.
type ClientListQuery struct {
	ProjectID  string
	Offset     int
	Limit      int
	Descending bool
	Search     string
}
