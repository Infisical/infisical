package agentvaulttest

import (
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/agentvault/store"
)

// GrantSeed is one grant to seed, held by UserID or, when set, by GroupID.
type GrantSeed struct {
	OrgID        uuid.UUID
	ProjectID    string
	ResourceType string
	ResourceID   string
	UserID       uuid.UUID
	GroupID      *uuid.UUID
	IsActive     bool
}

// Seeder writes the rows the contract reads: real rows for Postgres, entries for the fake.
type Seeder interface {
	Org(t *testing.T) uuid.UUID
	Project(t *testing.T, orgID uuid.UUID, kind string, original, deleted bool) string
	// Resource inserts a row of resource in projectID. inline marks a service or skill sent with a session; proxyType
	// applies to proxies.
	Resource(t *testing.T, resource store.Resource, projectID string, inline bool, proxyType string) string
	User(t *testing.T) uuid.UUID
	Group(t *testing.T, orgID uuid.UUID, members ...uuid.UUID) uuid.UUID
	Grant(t *testing.T, in GrantSeed)
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, seed Seeder) {
	t.Helper()
	ctx := t.Context()
	org := seed.Org(t)
	other := seed.Org(t)
	live := seed.Project(t, org, "agent-vault", false, false)
	original := seed.Project(t, org, "agent-vault", true, false)
	deleted := seed.Project(t, org, "agent-vault", false, true)
	secrets := seed.Project(t, org, "secret-manager", false, false)
	elsewhere := seed.Project(t, other, "agent-vault", false, false)

	t.Run("finds only live agent vault projects of the org", func(t *testing.T) {
		for id, want := range map[string]string{live: live, deleted: "", secrets: "", elsewhere: "", uuid.NewString(): ""} {
			got, err := s.FindProjectID(ctx, org, id)
			if err != nil || got != want {
				t.Fatalf("FindProjectID(%s) = %q, %v; want %q", id, got, err, want)
			}
		}
	})

	t.Run("finds the original project", func(t *testing.T) {
		got, err := s.FindOriginalProjectID(ctx, org)
		if err != nil || got != original {
			t.Fatalf("FindOriginalProjectID = %q, %v; want %q", got, err, original)
		}
		got, err = s.FindOriginalProjectID(ctx, other)
		if err != nil || got != "" {
			t.Fatalf("FindOriginalProjectID(other) = %q, %v; want none", got, err)
		}
	})

	t.Run("filters project ids", func(t *testing.T) {
		got, err := s.FilterProjectIDs(ctx, org, []string{live, deleted, secrets, elsewhere, original})
		slices.Sort(got)
		want := []string{live, original}
		slices.Sort(want)
		if err != nil || !slices.Equal(got, want) {
			t.Fatalf("FilterProjectIDs = %v, %v; want %v", got, err, want)
		}
	})

	t.Run("finds a resource's project", func(t *testing.T) {
		bundle := seed.Resource(t, store.ResourceAccessBundle, live, false, "")
		deletedBundle := seed.Resource(t, store.ResourceAccessBundle, deleted, false, "")
		proxy := seed.Resource(t, store.ResourceProxy, live, false, "proxy")
		gateway := seed.Resource(t, store.ResourceProxy, live, false, "mcp-gateway")
		cases := []struct {
			lookup store.ResourceLookup
			want   string
		}{
			{store.ResourceLookup{Resource: store.ResourceAccessBundle, ID: bundle, OrgID: org}, live},
			{store.ResourceLookup{Resource: store.ResourceAccessBundle, ID: bundle, OrgID: other}, ""},
			{store.ResourceLookup{Resource: store.ResourceAccessBundle, ID: deletedBundle, OrgID: org}, ""},
			{store.ResourceLookup{Resource: store.ResourceAccessBundle, ID: uuid.NewString(), OrgID: org}, ""},
			{store.ResourceLookup{Resource: store.ResourceProxy, ID: proxy, OrgID: org, ProxyType: "proxy"}, live},
			{store.ResourceLookup{Resource: store.ResourceProxy, ID: gateway, OrgID: org, ProxyType: "proxy"}, ""},
			{store.ResourceLookup{Resource: store.ResourceProxy, ID: gateway, OrgID: org, ProxyType: "mcp-gateway"}, live},
		}
		for _, c := range cases {
			got, err := s.FindResourceProjectID(ctx, c.lookup)
			if err != nil || got != c.want {
				t.Fatalf("FindResourceProjectID(%+v) = %q, %v; want %q", c.lookup, got, err, c.want)
			}
		}
	})

	t.Run("lists direct and group grants", func(t *testing.T) {
		user := seed.User(t)
		stranger := seed.User(t)
		group := seed.Group(t, org, user)
		direct := seed.Resource(t, store.ResourceAccessBundle, live, false, "")
		viaGroup := seed.Resource(t, store.ResourceAccessBundle, live, false, "")
		inactive := seed.Resource(t, store.ResourceAccessBundle, live, false, "")
		seed.Grant(t, GrantSeed{OrgID: org, ProjectID: live, ResourceType: models.ResourceTypeAccessBundle, ResourceID: direct, UserID: user, IsActive: true})
		seed.Grant(t, GrantSeed{OrgID: org, ProjectID: live, ResourceType: models.ResourceTypeAccessBundle, ResourceID: viaGroup, GroupID: &group, IsActive: true})
		seed.Grant(t, GrantSeed{OrgID: org, ProjectID: live, ResourceType: models.ResourceTypeAccessBundle, ResourceID: inactive, UserID: user, IsActive: false})
		seed.Grant(t, GrantSeed{OrgID: org, ProjectID: live, ResourceType: models.ResourceTypeAccessBundle, ResourceID: direct, UserID: stranger, IsActive: true})

		got, err := s.ListResourceGrants(ctx, live, user, models.GrantResourceTypes)
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 3 {
			t.Fatalf("ListResourceGrants = %+v; want 3 grants", got)
		}
		for _, grant := range got {
			switch grant.ResourceID {
			case direct:
				if grant.ViaGroupID != nil || !grant.IsActive {
					t.Fatalf("direct grant = %+v", grant)
				}
			case viaGroup:
				if grant.ViaGroupID == nil || *grant.ViaGroupID != group.String() {
					t.Fatalf("group grant = %+v", grant)
				}
			case inactive:
				if grant.IsActive {
					t.Fatalf("inactive grant = %+v", grant)
				}
			default:
				t.Fatalf("unexpected grant %+v", grant)
			}
		}
		none, err := s.ListResourceGrants(ctx, live, user, []string{models.ResourceTypeSkill})
		if err != nil || len(none) != 0 {
			t.Fatalf("ListResourceGrants(skills) = %+v, %v; want none", none, err)
		}
	})
}
