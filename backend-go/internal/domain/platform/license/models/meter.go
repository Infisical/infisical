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

// UsageScope is what a usage count covers: one org (with its sub-orgs), or the whole instance,
// which is what a self-hosted license is billed for.
type UsageScope struct {
	orgID string
}

// WholeInstance counts every org in the database.
func WholeInstance() UsageScope { return UsageScope{orgID: ""} }

func OrgUsage(orgID string) UsageScope { return UsageScope{orgID: orgID} }

// OrgID is the org to count; ok is false for the whole instance.
func (s UsageScope) OrgID() (orgID string, ok bool) { return s.orgID, s.orgID != "" }

// UsageAttribution says where counted units live. ProjectID is nil for units held at the org.
type UsageAttribution struct {
	OrgID     string
	ProjectID *string
	Count     int
}

// UsageBreakdown explains a count: Rows add up to Total minus Users (users are counted but not attributed).
type UsageBreakdown struct {
	Total int
	Users int
	Rows  []UsageAttribution
}
