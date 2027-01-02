// Package models holds the KMIP server: a daemon an organization runs that relays KMIP requests
// to Infisical. It authenticates through Resource Auth and fetches its TLS certificate on connect.
package models

import (
	"time"

	"github.com/google/uuid"
)

// DefaultTTL is the server certificate lifetime when the server has no TTL of its own.
const DefaultTTL = "1y"

// Server is one KMIP server. The certificate settings live on the server so its daemon does not
// pass them on every launch.
type Server struct {
	ID    uuid.UUID
	OrgID uuid.UUID
	Name  string
	// TokenVersion invalidates the access tokens issued before it was last bumped.
	TokenVersion   int
	HostnamesOrIPs *string
	TTL            *string
	KeyAlgorithm   *string
	CreatedAt      time.Time
	UpdatedAt      time.Time
}

// CertificateTTL is the lifetime of the TLS certificate issued when the server connects.
func (s *Server) CertificateTTL() string {
	if s.TTL == nil {
		return DefaultTTL
	}
	return *s.TTL
}

// CanConnect reports whether the server has the names its TLS certificate is issued for.
func (s *Server) CanConnect() bool { return s.HostnamesOrIPs != nil && *s.HostnamesOrIPs != "" }

// Changes are the certificate settings to change; a nil field is left alone.
type Changes struct {
	HostnamesOrIPs *string
	KeyAlgorithm   *string
	// TTL changes only when SetTTL is true, so a custom TTL can be cleared.
	TTL    *string
	SetTTL bool
}

func (c Changes) Empty() bool { return c.HostnamesOrIPs == nil && c.KeyAlgorithm == nil && !c.SetTTL }
