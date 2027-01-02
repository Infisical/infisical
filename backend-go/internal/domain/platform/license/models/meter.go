package models

// MeterScope says which org a meter is reported at.
type MeterScope string

const (
	// MeterScopeOrg reports at the org that changed.
	MeterScopeOrg MeterScope = "org"
	// MeterScopeOrgTree counts the root and its sub-orgs as one, reported at the root.
	MeterScopeOrgTree MeterScope = "org-tree"
)

// MeterSource says how a meter's value reaches the License Server.
type MeterSource string

const (
	// MeterSourceCount: a domain registers a counter and License reports its current value.
	MeterSourceCount MeterSource = "count"
	// MeterSourceEvents: the owning domain records each fact, so there is nothing to count.
	MeterSourceEvents MeterSource = "events"
)

// Meter is a usage dimension billed by the License Server. Name one with these variables, never its key.
type Meter struct {
	Key    string
	Scope  MeterScope
	Source MeterSource
}

var (
	MeterIdentities = Meter{Key: "identities", Scope: MeterScopeOrg, Source: MeterSourceCount}
	// MeterUserIdentities counts human users (org members) only, for legacy per-user plans.
	MeterUserIdentities   = Meter{Key: "user_identities", Scope: MeterScopeOrg, Source: MeterSourceCount}
	MeterSecretIdentities = Meter{Key: "secret_identities", Scope: MeterScopeOrg, Source: MeterSourceCount}
	MeterPamIdentities    = Meter{Key: "pam_identities", Scope: MeterScopeOrg, Source: MeterSourceCount}
	// MeterAgentVaultBrokeredRequests is billed to the root org, like the PKI meters.
	MeterAgentVaultBrokeredRequests = Meter{Key: "agent_vault_brokered_requests", Scope: MeterScopeOrgTree, Source: MeterSourceEvents}
	MeterInternalCas                = Meter{Key: "internal_cas", Scope: MeterScopeOrgTree, Source: MeterSourceCount}
	MeterActiveCerts                = Meter{Key: "active_certs", Scope: MeterScopeOrgTree, Source: MeterSourceCount}
	MeterWildcardCerts              = Meter{Key: "wildcard_certs", Scope: MeterScopeOrgTree, Source: MeterSourceCount}
)

func AllMeters() []Meter {
	return []Meter{
		MeterIdentities, MeterUserIdentities, MeterSecretIdentities, MeterPamIdentities,
		MeterAgentVaultBrokeredRequests, MeterInternalCas, MeterActiveCerts, MeterWildcardCerts,
	}
}

// MeterFromKey is for keys that arrive as strings: queued jobs (pods of the TypeScript release share
// them) and License Server catalog dimensions. ok is false for a key no meter defines.
func MeterFromKey(key string) (meter Meter, ok bool) {
	for _, candidate := range AllMeters() {
		if candidate.Key == key {
			return candidate, true
		}
	}
	return Meter{}, false
}
