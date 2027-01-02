// Package telemetrytest holds the in-memory instance stats store and the contract both stores meet.
package telemetrytest

import (
	"context"
	"sync"

	"github.com/infisical/api/internal/domain/platform/telemetry/models"
)

// Fixture is one org as the instance stats see it.
type Fixture struct {
	OrgName string
	// Users are accepted org members; GhostUsers exist without being counted.
	Users      int
	GhostUsers int
	// ProjectTypes is one project per entry.
	ProjectTypes []string
	// CustomOrgRoles are roles a customer made; BuiltInOrgRoles carry a slug the product ships.
	CustomOrgRoles  int
	BuiltInOrgRoles int
}

// FakeStore counts the fixtures it was given.
type FakeStore struct {
	mu       sync.Mutex
	nextID   int
	fixtures map[string]Fixture
	Err      error
}

func NewFakeStore() *FakeStore { return &FakeStore{fixtures: map[string]Fixture{}} }

// Add stores the org and returns its ID.
func (f *FakeStore) Add(fixture Fixture) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nextID++
	id := "org-" + string(rune('a'+f.nextID))
	f.fixtures[id] = fixture
	return id
}

func (f *FakeStore) InstanceStats(context.Context) (*models.InstanceStats, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.Err != nil {
		return nil, f.Err
	}
	stats := &models.InstanceStats{
		Counts:     map[string]int{},
		Breakdowns: map[string]map[string]int{"projectTypeBreakdown": {}},
	}
	for id, fixture := range f.fixtures {
		stats.Counts["users"] += fixture.Users
		stats.Counts["projects"] += len(fixture.ProjectTypes)
		stats.Counts["customOrgRoles"] += fixture.CustomOrgRoles
		for _, projectType := range fixture.ProjectTypes {
			stats.Breakdowns["projectTypeBreakdown"][projectType]++
		}
		stats.Organizations = append(stats.Organizations, models.OrgInstanceStats{
			OrgID: id, Name: fixture.OrgName, Users: fixture.Users, Projects: len(fixture.ProjectTypes),
		})
	}
	return stats, nil
}
