package models

// OrgInstanceStats is one org's share of a self-hosted instance.
type OrgInstanceStats struct {
	OrgID    string
	Name     string
	Users    int
	Projects int
}

// InstanceStats is what a self-hosted instance reports about itself once a day.
type InstanceStats struct {
	// Counts holds one number per reported property, keyed by the property's name.
	Counts map[string]int
	// Breakdowns splits a count by type, keyed by the property's name and then by the type.
	Breakdowns    map[string]map[string]int
	Organizations []OrgInstanceStats
}

// Properties is the stats as the PostHog event carries them.
func (s *InstanceStats) Properties() map[string]any {
	properties := make(map[string]any, len(s.Counts)+len(s.Breakdowns)+3)
	for name, count := range s.Counts {
		properties[name] = count
	}
	for name, breakdown := range s.Breakdowns {
		properties[name] = breakdown
	}
	names := make([]string, len(s.Organizations))
	breakdown := make([]map[string]any, len(s.Organizations))
	for i, org := range s.Organizations {
		names[i] = org.Name
		breakdown[i] = map[string]any{"orgId": org.OrgID, "name": org.Name, "users": org.Users, "projects": org.Projects}
	}
	properties["organizations"] = len(s.Organizations)
	properties["organizationNames"] = names
	properties["organizationBreakdown"] = breakdown
	return properties
}
