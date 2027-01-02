// Package models holds the MCP gateway: a row of agent_vault_proxies with type mcp-gateway. It shares the proxies'
// token, heartbeat and permission, has no certificate authority or traffic policy, and always has a public URL,
// except the managed one, which Infisical serves on its own address for each project.
// Spec: backend/src/ee/services/agent-vault-mcp-gateway.
package models

import (
	"fmt"
	"time"

	"github.com/google/uuid"

	proxymodels "github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// ManagedName is not a valid slug, so no MCP gateway an admin creates can take it.
const ManagedName = "Managed by Infisical"

const heartbeatMissesAllowed = 3

// Record is a row of agent_vault_proxies of type mcp-gateway.
type Record struct {
	ID           uuid.UUID
	ProjectID    string
	OrgID        string
	Hosting      proxymodels.Hosting
	Name         string
	Description  *string
	TokenVersion int
	Heartbeat    *time.Time
	HeartbeatTTL *int
	PollInterval int
	PublicURL    *string
	Enabled      bool
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

type Gateway struct {
	rec Record
}

// NewGateway builds a self-hosted MCP gateway to insert. tokenVersion starts at 1: Revoke Access only counts a
// resource as revocable once it is above 0.
func NewGateway(projectID, name string, description *string, publicURL string, pollInterval int) *Gateway {
	if pollInterval == 0 {
		pollInterval = proxymodels.DefaultPollInterval
	}
	return &Gateway{rec: Record{
		ProjectID: projectID, Hosting: proxymodels.HostingSelfHosted, Name: name, Description: description,
		TokenVersion: 1, PollInterval: pollInterval, PublicURL: &publicURL, Enabled: true,
	}}
}

func RestoreGateway(rec Record) *Gateway { return &Gateway{rec: rec} }

func (g *Gateway) Record() Record { return g.rec }

func (g *Gateway) ID() uuid.UUID                { return g.rec.ID }
func (g *Gateway) ProjectID() string            { return g.rec.ProjectID }
func (g *Gateway) OrgID() string                { return g.rec.OrgID }
func (g *Gateway) Name() string                 { return g.rec.Name }
func (g *Gateway) Description() *string         { return g.rec.Description }
func (g *Gateway) TokenVersion() int            { return g.rec.TokenVersion }
func (g *Gateway) PollInterval() int            { return g.rec.PollInterval }
func (g *Gateway) Enabled() bool                { return g.rec.Enabled }
func (g *Gateway) Hosting() proxymodels.Hosting { return g.rec.Hosting }
func (g *Gateway) CreatedAt() time.Time         { return g.rec.CreatedAt }
func (g *Gateway) UpdatedAt() time.Time         { return g.rec.UpdatedAt }
func (g *Gateway) IsManaged() bool              { return g.rec.Hosting == proxymodels.HostingManaged }

// PublicURL is the address admins gave a self-hosted gateway; the managed one has none.
func (g *Gateway) PublicURL() *string {
	if g.IsManaged() {
		return nil
	}
	return g.rec.PublicURL
}

// Heartbeat is the self-hosted gateway's last check-in; Infisical runs the managed one, so it reports none.
func (g *Gateway) Heartbeat() *time.Time {
	if g.IsManaged() {
		return nil
	}
	return g.rec.Heartbeat
}

// Availability is whether apps can use the gateway on this instance. Only the managed one reports it: it is served
// by this instance, so it can't work where the instance can't. A self-hosted one is checked when it is created.
type Availability struct {
	UnavailableReason string
	McpURL            string
	IsHealthy         bool
}

func (g *Gateway) Availability(instance Instance, org Org, now time.Time) Availability {
	if !g.IsManaged() {
		return Availability{McpURL: *g.rec.PublicURL + EndpointPath, IsHealthy: g.isBeating(now)}
	}
	reason := instance.CantServeReason(org)
	if reason != "" {
		return Availability{UnavailableReason: reason}
	}
	return Availability{McpURL: instance.ManagedResource(g.rec.ProjectID), IsHealthy: g.rec.Enabled}
}

// isBeating is judged against heartbeatTTL, the interval the process was running at its last check-in.
func (g *Gateway) isBeating(now time.Time) bool {
	if g.rec.Heartbeat == nil {
		return false
	}
	interval := g.rec.PollInterval
	if g.rec.HeartbeatTTL != nil {
		interval = *g.rec.HeartbeatTTL
	}
	return g.rec.Heartbeat.After(now.Add(-time.Duration(interval*heartbeatMissesAllowed) * time.Second))
}

// Update holds an admin's changes; nil leaves a field as it is. PublicURL is already canonical.
type Update struct {
	Name         *string
	Description  **string
	PublicURL    *string
	PollInterval *int
	Enabled      *bool
}

// CheckUpdate refuses what the gateway's hosting doesn't allow to change: Infisical sets the managed one's name, URL
// and poll interval, and only the managed one can be disabled.
func (g *Gateway) CheckUpdate(u Update) error {
	if g.IsManaged() {
		if u.Name != nil || u.PublicURL != nil || u.PollInterval != nil {
			return errutil.BadRequest("The managed MCP gateway's name, URL and poll interval are set by Infisical and can't be changed.")
		}
		return nil
	}
	if u.Enabled != nil {
		return errutil.BadRequest("Only the managed MCP gateway can be disabled. Revoke this MCP gateway's access to stop it instead.")
	}
	return nil
}

// Apply changes the gateway's settings; CheckUpdate must have accepted u.
func (g *Gateway) Apply(u Update) {
	if u.Name != nil {
		g.rec.Name = *u.Name
	}
	if u.Description != nil {
		g.rec.Description = *u.Description
	}
	if u.PublicURL != nil {
		g.rec.PublicURL = u.PublicURL
	}
	if u.PollInterval != nil {
		g.rec.PollInterval = *u.PollInterval
	}
	if u.Enabled != nil {
		g.rec.Enabled = *u.Enabled
	}
}

// ChangesPublicURL reports whether saving to would move the gateway to another address.
func (g *Gateway) ChangesPublicURL(to string) bool {
	return g.rec.PublicURL == nil || *g.rec.PublicURL != to
}

// SelfHostedOnly refuses an action the managed gateway can't take: Infisical runs it, so it has no token to rotate,
// revoke or delete with it.
type SelfHostedOnly string

const (
	ActionDeleted     SelfHostedOnly = "deleted"
	ActionRevoked     SelfHostedOnly = "revoked"
	ActionGivenAToken SelfHostedOnly = "given a token"
)

func (g *Gateway) AssertSelfHosted(action SelfHostedOnly) error {
	if !g.IsManaged() {
		return nil
	}
	if action == ActionGivenAToken {
		return errutil.BadRequest("The managed MCP gateway can't be given a token. Infisical runs it, so it has no token to rotate.")
	}
	return errutil.BadRequest("%s", fmt.Sprintf("The managed MCP gateway can't be %s. Disable it instead if apps shouldn't use it.", action))
}

// RevokeAccess invalidates the token the gateway holds; RotateToken does the same and then a new token is issued.
func (g *Gateway) RevokeAccess() {
	g.rec.TokenVersion++
	g.rec.Heartbeat = nil
	g.rec.HeartbeatTTL = nil
}

func (g *Gateway) RotateToken() { g.RevokeAccess() }

// LimitReachedMessage is the per-project cap, counted separately from proxies.
func LimitReachedMessage() string {
	return fmt.Sprintf("Agent Vault allows up to %d MCP gateways per project. Delete one you no longer use to add another.", proxymodels.MaxPerProject)
}

func NameTakenMessage(name string) string {
	return proxymodels.NameTakenMessage(proxymodels.TypeMcpGateway, name)
}
