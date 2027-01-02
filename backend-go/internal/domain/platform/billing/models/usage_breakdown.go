package models

import (
	"cmp"
	"slices"
	"strings"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
)

// BreakdownDimension is how a meter's usage breakdown reads.
type BreakdownDimension struct {
	Meter licensemodels.Meter
	// Unit is what the meter counts, singular.
	Unit string
	// HasProjectDetail lists units per project rather than per org only.
	HasProjectDetail bool
	// Scoped is false for a single org-wide figure (user identities).
	Scoped bool
}

// BreakdownDimensions are the dimensions the API breaks down, in the order it documents them.
func BreakdownDimensions() []BreakdownDimension {
	return []BreakdownDimension{
		{licensemodels.MeterIdentities, "machine identity", true, true},
		{licensemodels.MeterUserIdentities, "user identity", false, false},
		{licensemodels.MeterSecretIdentities, "secret identity", true, true},
		{licensemodels.MeterPamIdentities, "PAM identity", false, true},
		{licensemodels.MeterInternalCas, "internal CA", false, true},
		{licensemodels.MeterActiveCerts, "active certificate", false, true},
		{licensemodels.MeterWildcardCerts, "wildcard certificate", false, true},
	}
}

func BreakdownDimensionFromKey(key string) (dimension BreakdownDimension, ok bool) {
	for _, candidate := range BreakdownDimensions() {
		if candidate.Meter.Key == key {
			return candidate, true
		}
	}
	return BreakdownDimension{}, false
}

// ProjectIDsIn are the projects whose names a breakdown shows: only those a project-level row names.
func (d BreakdownDimension) ProjectIDsIn(usage licensemodels.UsageBreakdown) []string {
	if !d.Scoped || !d.HasProjectDetail {
		return nil
	}
	var ids []string
	for _, row := range usage.Rows {
		if row.ProjectID != nil && *row.ProjectID != "" && !slices.Contains(ids, *row.ProjectID) {
			ids = append(ids, *row.ProjectID)
		}
	}
	return ids
}

// BreakdownOrg names an org of the breakdown's roster; RootOrgID is "" for a root org.
type BreakdownOrg struct {
	ID        string
	Name      string
	RootOrgID string
}

type BreakdownProject struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Count int    `json:"count"`
}

type BreakdownScope struct {
	OrgID         string             `json:"orgId"`
	Name          string             `json:"name"`
	IsRoot        bool               `json:"isRoot"`
	ParentOrgName *string            `json:"parentOrgName"`
	Count         int                `json:"count"`
	OrgLevelCount int                `json:"orgLevelCount"`
	Projects      []BreakdownProject `json:"projects"`
}

// UsageBreakdown is a meter's count split by the org and project that hold it.
type UsageBreakdown struct {
	DimensionKey     string           `json:"dimensionKey"`
	Total            int              `json:"total"`
	UserCount        int              `json:"userCount"`
	ScopedCount      int              `json:"scopedCount"`
	HasProjectDetail bool             `json:"hasProjectDetail"`
	Unit             string           `json:"unit"`
	Scopes           []BreakdownScope `json:"scopes"`
}

// AssembleUsageBreakdown lists an org only once it contributes, since a tree can carry far more
// sub-orgs than a product uses; keepEmptyOrgID (a tree's root, "" instance-wide) is listed even at
// zero, so the reader sees it holds nothing. Units held by an org or project deleted since they
// were counted keep their own row, so the parts still add up to the total.
func AssembleUsageBreakdown(dimension BreakdownDimension, usage licensemodels.UsageBreakdown, orgs []BreakdownOrg, projectNames map[string]string, keepEmptyOrgID string) UsageBreakdown {
	breakdown := UsageBreakdown{
		DimensionKey: dimension.Meter.Key, Total: usage.Total, UserCount: usage.Users,
		ScopedCount: usage.Total - usage.Users, HasProjectDetail: dimension.Scoped && dimension.HasProjectDetail,
		Unit: dimension.Unit, Scopes: []BreakdownScope{},
	}
	if !dimension.Scoped {
		return breakdown
	}

	orgNames := make(map[string]string, len(orgs))
	scopes := make(map[string]*BreakdownScope, len(orgs))
	for _, org := range orgs {
		orgNames[org.ID] = org.Name
		scope := &BreakdownScope{OrgID: org.ID, Name: org.Name, IsRoot: org.RootOrgID == "", Projects: []BreakdownProject{}}
		scopes[org.ID] = scope
	}
	// A sub-org can be listed before its root.
	for _, org := range orgs {
		if name, known := orgNames[org.RootOrgID]; known && org.RootOrgID != "" {
			scopes[org.ID].ParentOrgName = &name
		}
	}

	for _, row := range usage.Rows {
		scope := scopes[row.OrgID]
		if scope == nil {
			scope = &BreakdownScope{OrgID: row.OrgID, Name: "Deleted organization", Projects: []BreakdownProject{}}
			scopes[row.OrgID] = scope
		}
		scope.Count += row.Count
		if !dimension.HasProjectDetail || row.ProjectID == nil || *row.ProjectID == "" {
			scope.OrgLevelCount += row.Count
			continue
		}
		name, known := projectNames[*row.ProjectID]
		if !known {
			name = "Deleted project"
		}
		scope.Projects = append(scope.Projects, BreakdownProject{ID: *row.ProjectID, Name: name, Count: row.Count})
	}

	for _, scope := range scopes {
		if scope.Count == 0 && scope.OrgID != keepEmptyOrgID {
			continue
		}
		slices.SortStableFunc(scope.Projects, func(a, b BreakdownProject) int {
			return cmp.Or(cmp.Compare(b.Count, a.Count), compareNames(a.Name, b.Name))
		})
		breakdown.Scopes = append(breakdown.Scopes, *scope)
	}
	slices.SortFunc(breakdown.Scopes, func(a, b BreakdownScope) int {
		rootFirst := 0
		if a.IsRoot != b.IsRoot {
			rootFirst = 1
			if a.IsRoot {
				rootFirst = -1
			}
		}
		return cmp.Or(rootFirst, cmp.Compare(b.Count, a.Count), compareNames(a.Name, b.Name), cmp.Compare(a.OrgID, b.OrgID))
	})
	return breakdown
}

// compareNames orders names case-insensitively first, as the locale comparison the page was
// built against does.
func compareNames(a, b string) int {
	return cmp.Or(cmp.Compare(strings.ToLower(a), strings.ToLower(b)), cmp.Compare(a, b))
}
