// Package models describes how a deployed component (a gateway, relay, KMIP
// server or Agent Vault proxy) proves who it is. The owner of the component
// authorizes callers and keeps its own row and tokenVersion; this domain only
// holds which login method the component is bound to and the single-use
// enrollment tokens of the token method.
package models

import "github.com/infisical/api/internal/platform/auth"

// ResourceType values are frozen: audit logs and telemetry record them.
type ResourceType string

const (
	ResourceGateway         ResourceType = "gateway"
	ResourceRelay           ResourceType = "relay"
	ResourceKmip            ResourceType = "kmip"
	ResourceAgentVaultProxy ResourceType = "agentVaultProxy"
)

// Label is the name error messages use for the resource.
func (t ResourceType) Label() string {
	switch t {
	case ResourceGateway:
		return "Gateway"
	case ResourceRelay:
		return "Relay"
	case ResourceKmip:
		return "KMIP server"
	case ResourceAgentVaultProxy:
		return "Agent Vault proxy"
	}
	return string(t)
}

// AccessTokenType is the authTokenType claim of the resource's access token.
func (t ResourceType) AccessTokenType() auth.AuthTokenType {
	switch t {
	case ResourceGateway:
		return auth.AuthTokenTypeGatewayAccessToken
	case ResourceRelay:
		return auth.AuthTokenTypeRelayAccessToken
	case ResourceKmip:
		return auth.AuthTokenTypeKmipServerAccessToken
	case ResourceAgentVaultProxy:
		return auth.AuthTokenTypeAgentVaultProxyAccessToken
	}
	return ""
}

// AccessTokenIDClaim is the claim that carries the resource's ID. The auth
// middleware reads it back, so it must match tokens already issued.
func (t ResourceType) AccessTokenIDClaim() string {
	switch t {
	case ResourceGateway:
		return "gatewayId"
	case ResourceRelay:
		return "relayId"
	case ResourceKmip:
		return "kmipServerId"
	case ResourceAgentVaultProxy:
		return "agentVaultProxyId"
	}
	return ""
}

// enrollmentTokenPrefix tells Agent Vault proxy tokens apart from the rest.
func (t ResourceType) enrollmentTokenPrefix() string {
	if t == ResourceAgentVaultProxy {
		return "avp_"
	}
	return "gwe_"
}

// ResourceRef names one deployed component.
type ResourceRef struct {
	Type ResourceType
	ID   string
}

// MethodType is how a resource logs in. Identity is legacy state derived from
// a gateway or relay's identityId: shown in views, never stored as a binding.
type MethodType string

const (
	MethodAws        MethodType = "aws"
	MethodGcp        MethodType = "gcp"
	MethodKubernetes MethodType = "kubernetes"
	MethodToken      MethodType = "token"
	MethodIdentity   MethodType = "identity"
)

// Binding is the login method a resource is bound to; one per resource.
type Binding struct {
	ID       string
	Resource ResourceRef
	Method   MethodType
}

// AcceptsEnrollmentTokens reports whether tokens may be minted for the binding.
func (b *Binding) AcceptsEnrollmentTokens() bool { return b != nil && b.Method == MethodToken }
