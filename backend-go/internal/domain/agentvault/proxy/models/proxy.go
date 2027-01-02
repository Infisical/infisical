// Package models holds Agent Vault proxies and MCP gateways, which share the agent_vault_proxies table.
// Spec: backend/src/ee/services/agent-vault-proxy.
package models

import (
	"fmt"
	"time"

	"github.com/google/uuid"
)

// Type is fixed at create: /proxies and /mcp-gateways each reach only their own.
type Type string

const (
	TypeProxy      Type = "proxy"
	TypeMcpGateway Type = "mcp-gateway"
)

type Hosting string

const (
	HostingSelfHosted Hosting = "self-hosted"
	HostingManaged    Hosting = "managed"
)

// TrafficPolicy is what the admin API reads and writes. The row stores the legacy name bundle-hosts for
// service-hosts, because a released CLI only blocks under that exact value.
type TrafficPolicy string

const (
	TrafficPolicyAnyHost      TrafficPolicy = "any-host"
	TrafficPolicyServiceHosts TrafficPolicy = "service-hosts"
	TrafficPolicyBundleHosts  TrafficPolicy = "bundle-hosts"
)

// Stored returns the value written to the row.
func (p TrafficPolicy) Stored() TrafficPolicy {
	if p == TrafficPolicyServiceHosts {
		return TrafficPolicyBundleHosts
	}
	return p
}

// View returns the value the admin API shows.
func (p TrafficPolicy) View() TrafficPolicy {
	if p == TrafficPolicyBundleHosts {
		return TrafficPolicyServiceHosts
	}
	return p
}

const (
	// MaxPerProject applies per type: a project holds up to this many proxies and, separately, MCP gateways.
	MaxPerProject           = 10
	DefaultPollInterval     = 60
	heartbeatMissesAllowed  = 3
	AllowedHostsSubject     = "host exception"
	initialTokenVersion     = 1
	defaultTrafficPolicyRaw = TrafficPolicyAnyHost
)

// NameTakenMessage is the same for a create and a rename; names are unique per project and type.
func NameTakenMessage(t Type, name string) string {
	if t == TypeMcpGateway {
		return fmt.Sprintf("An MCP gateway named '%s' already exists in this project", name)
	}
	return fmt.Sprintf("A proxy named '%s' already exists in this project", name)
}

func LimitReachedMessage() string {
	return fmt.Sprintf("Agent Vault allows up to %d proxies per project. Delete one you no longer use to add another.", MaxPerProject)
}

// RootCa is a proxy's certificate authority as stored: the certificate in plain text and its key sealed with the
// project data key.
type RootCa struct {
	Certificate         string
	EncryptedPrivateKey []byte
	Fingerprint         string
	ExpiresAt           time.Time
}

// Record is a row of agent_vault_proxies.
type Record struct {
	ID                        uuid.UUID
	ProjectID                 string
	OrgID                     string
	Type                      Type
	Hosting                   Hosting
	Name                      string
	Description               *string
	TokenVersion              int
	RootCaCertificate         *string
	EncryptedRootCaPrivateKey []byte
	RootCaFingerprint         *string
	RootCaExpiresAt           *time.Time
	Heartbeat                 *time.Time
	HeartbeatTTL              *int
	TrafficPolicy             TrafficPolicy
	AllowedHosts              *string
	PollInterval              int
	PublicURL                 *string
	Enabled                   bool
	CreatedAt                 time.Time
	UpdatedAt                 time.Time
}

// Proxy is one row of agent_vault_proxies of type proxy.
type Proxy struct {
	rec Record
}

// Settings are what an admin chooses for a proxy.
type Settings struct {
	TrafficPolicy TrafficPolicy
	AllowedHosts  *string
	PollInterval  int
}

// NewProxy builds a proxy to insert, holding the CA made for it. tokenVersion starts at 1: Revoke Access only
// counts a resource as revocable once it is above 0.
func NewProxy(projectID, name string, description *string, settings Settings, ca RootCa) (*Proxy, error) {
	if settings.TrafficPolicy == "" {
		settings.TrafficPolicy = defaultTrafficPolicyRaw
	}
	if settings.PollInterval == 0 {
		settings.PollInterval = DefaultPollInterval
	}
	if err := validateSettings(settings); err != nil {
		return nil, err
	}
	fingerprint, expiresAt := ca.Fingerprint, ca.ExpiresAt
	return &Proxy{rec: Record{
		ID:                        uuid.New(),
		ProjectID:                 projectID,
		Type:                      TypeProxy,
		Hosting:                   HostingSelfHosted,
		Name:                      name,
		Description:               description,
		TokenVersion:              initialTokenVersion,
		RootCaCertificate:         &ca.Certificate,
		EncryptedRootCaPrivateKey: ca.EncryptedPrivateKey,
		RootCaFingerprint:         &fingerprint,
		RootCaExpiresAt:           &expiresAt,
		TrafficPolicy:             settings.TrafficPolicy.Stored(),
		AllowedHosts:              settings.AllowedHosts,
		PollInterval:              settings.PollInterval,
		Enabled:                   true,
	}}, nil
}

func validateSettings(s Settings) error {
	switch s.TrafficPolicy {
	case TrafficPolicyAnyHost, TrafficPolicyServiceHosts, TrafficPolicyBundleHosts:
	default:
		return fmt.Errorf("unknown traffic policy %q", s.TrafficPolicy)
	}
	if s.PollInterval < 10 || s.PollInterval > 300 {
		return fmt.Errorf("poll interval %d is outside 10..300", s.PollInterval)
	}
	return nil
}

// RestoreProxy trusts a stored row.
func RestoreProxy(rec Record) *Proxy { return &Proxy{rec: rec} }

func (p *Proxy) Record() Record { return p.rec }

func (p *Proxy) ID() uuid.UUID               { return p.rec.ID }
func (p *Proxy) ProjectID() string           { return p.rec.ProjectID }
func (p *Proxy) OrgID() string               { return p.rec.OrgID }
func (p *Proxy) Name() string                { return p.rec.Name }
func (p *Proxy) TokenVersion() int           { return p.rec.TokenVersion }
func (p *Proxy) Description() *string        { return p.rec.Description }
func (p *Proxy) Heartbeat() *time.Time       { return p.rec.Heartbeat }
func (p *Proxy) AllowedHosts() *string       { return p.rec.AllowedHosts }
func (p *Proxy) PollInterval() int           { return p.rec.PollInterval }
func (p *Proxy) CreatedAt() time.Time        { return p.rec.CreatedAt }
func (p *Proxy) RootCaFingerprint() *string  { return p.rec.RootCaFingerprint }
func (p *Proxy) RootCaExpiresAt() *time.Time { return p.rec.RootCaExpiresAt }
func (p *Proxy) RootCaCertificate() *string  { return p.rec.RootCaCertificate }

// TrafficPolicyView is the policy as the admin API and the UI name it.
func (p *Proxy) TrafficPolicyView() TrafficPolicy { return p.rec.TrafficPolicy.View() }

// IsHealthy is judged against heartbeatTTL, the interval the process was running at its last check-in, not the
// saved pollInterval it only learns on its next poll.
func (p *Proxy) IsHealthy(now time.Time) bool {
	if p.rec.Heartbeat == nil {
		return false
	}
	interval := p.rec.PollInterval
	if p.rec.HeartbeatTTL != nil {
		interval = *p.rec.HeartbeatTTL
	}
	window := time.Duration(interval*heartbeatMissesAllowed) * time.Second
	return p.rec.Heartbeat.After(now.Add(-window))
}

// Update holds the admin changes to a proxy; nil leaves a field as it is.
type Update struct {
	Name          *string
	Description   **string
	TrafficPolicy *TrafficPolicy
	AllowedHosts  **string
	PollInterval  *int
}

// Apply changes the proxy's name, description and settings.
func (p *Proxy) Apply(u Update) error {
	next := Settings{TrafficPolicy: p.rec.TrafficPolicy, AllowedHosts: p.rec.AllowedHosts, PollInterval: p.rec.PollInterval}
	if u.TrafficPolicy != nil {
		next.TrafficPolicy = *u.TrafficPolicy
	}
	if u.AllowedHosts != nil {
		next.AllowedHosts = *u.AllowedHosts
	}
	if u.PollInterval != nil {
		next.PollInterval = *u.PollInterval
	}
	if err := validateSettings(next); err != nil {
		return err
	}
	if u.Name != nil {
		p.rec.Name = *u.Name
	}
	if u.Description != nil {
		p.rec.Description = *u.Description
	}
	p.rec.TrafficPolicy = next.TrafficPolicy.Stored()
	p.rec.AllowedHosts = next.AllowedHosts
	p.rec.PollInterval = next.PollInterval
	return nil
}

// ServesOwnCa reports a proxy started with --ca-cert: the fingerprint it reported differs from the certificate
// Infisical holds. heldFingerprint is the fingerprint of RootCaCertificate.
func (p *Proxy) ServesOwnCa(heldFingerprint string) bool {
	return p.rec.RootCaCertificate != nil && p.rec.RootCaFingerprint != nil && *p.rec.RootCaFingerprint != heldFingerprint
}

// RotateToken invalidates every token issued so far and swaps in a new CA. The fingerprint of a proxy serving
// its own CA is kept: it is the only record of that CA, and its next start reports it again.
func (p *Proxy) RotateToken(ca RootCa, servesOwnCa bool) {
	p.rec.TokenVersion++
	p.rec.Heartbeat = nil
	p.rec.HeartbeatTTL = nil
	p.rec.RootCaCertificate = &ca.Certificate
	p.rec.EncryptedRootCaPrivateKey = ca.EncryptedPrivateKey
	if !servesOwnCa {
		fingerprint, expiresAt := ca.Fingerprint, ca.ExpiresAt
		p.rec.RootCaFingerprint = &fingerprint
		p.rec.RootCaExpiresAt = &expiresAt
	}
}

// RevokeAccess invalidates the token it holds; rotating the token brings the proxy back.
func (p *Proxy) RevokeAccess() {
	p.rec.TokenVersion++
	p.rec.Heartbeat = nil
	p.rec.HeartbeatTTL = nil
}
