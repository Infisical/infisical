package models

import (
	"github.com/infisical/api/internal/platform/errutil"
)

// RotationStrategy is how a connection's own credentials are rotated (AppConnectionCredentialRotationStrategy).
type RotationStrategy string

const (
	RotationStrategyAzureClientSecret RotationStrategy = "azure-client-secret"
	RotationStrategyLdapPassword      RotationStrategy = "ldap-password"
)

// Credentials are a connection's decrypted credentials, as the JSON object the provider stores.
type Credentials map[string]any

func (c Credentials) String(key string) string {
	if value, ok := c[key].(string); ok {
		return value
	}
	return ""
}

// Method is what a provider and one of its auth methods together require of a connection.
// The provider registry builds it from the provider's definition; nothing else branches on a provider.
type Method struct {
	Provider Provider
	Method   string
	// Name is the method's display name ("API Key").
	Name string

	// RequiresGateway: the service can only be reached through a gateway.
	RequiresGateway bool
	// AuthenticatesAsGateway: the method stores no credentials of its own.
	AuthenticatesAsGateway bool
	// HandsCredentialsToGateway: the stored credentials go to the gateway itself, so moving to
	// another gateway means entering them again.
	HandsCredentialsToGateway bool
	UsesGitHubApp             bool
	// RotationStrategy is empty when the method cannot rotate its credentials.
	RotationStrategy RotationStrategy
	// AccountMismatch returns why updated cannot replace existing, for connections tied to the
	// external account they were created for. Nil when the provider has no such tie.
	AccountMismatch func(existing, updated Credentials) string
}

func (m Method) needsGateway() bool { return m.RequiresGateway || m.AuthenticatesAsGateway }

// IsBoundToExternalAccount reports whether AssertSameExternalAccount needs the stored credentials.
func (m Method) IsBoundToExternalAccount() bool { return m.AccountMismatch != nil }

// GitHubAppID is the GitHub App the credentials pick; ok is false when none was picked or the
// method uses no GitHub App.
func (m Method) GitHubAppID(credentials Credentials) (id string, ok bool) {
	if !m.UsesGitHubApp {
		return "", false
	}
	id, ok = credentials["gitHubAppId"].(string)
	return id, ok && id != ""
}

// AssertRoutable refuses a connection being created without the gateway its method needs.
func (m Method) AssertRoutable(route GatewayRoute) error {
	if !m.needsGateway() || !route.IsDirect() {
		return nil
	}
	if m.AuthenticatesAsGateway {
		return errutil.BadRequest("%s Connections that use the %s method authenticate as their gateway. Set gatewayId or gatewayPoolId.", m.Provider.Name(), m.Name)
	}
	return errutil.BadRequest("%s Connections need a gateway to reach the service they connect to. Set gatewayId or gatewayPoolId to a gateway that can reach it.", m.Provider.Name())
}

// AssertSameExternalAccount keeps new credentials in the account the connection was created for.
func (m Method) AssertSameExternalAccount(existing, updated Credentials) error {
	if m.AccountMismatch == nil {
		return nil
	}
	if mismatch := m.AccountMismatch(existing, updated); mismatch != "" {
		return errutil.BadRequest("%s", mismatch)
	}
	return nil
}
