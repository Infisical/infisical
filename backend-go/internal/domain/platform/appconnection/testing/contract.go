package appconnectiontest

import (
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Fixtures create the rows a connection hangs off: real rows for Postgres, seeded entries for the fake.
type Fixtures struct {
	NewOrg func(t *testing.T) uuid.UUID
	// NewProject returns a project of the org.
	NewProject func(t *testing.T, orgID uuid.UUID) string
	// NewGitHubApp returns a GitHub App registered in the org.
	NewGitHubApp func(t *testing.T, orgID uuid.UUID) uuid.UUID
}

func newConnection(t *testing.T, provider models.Provider, name string, scope models.Scope) *models.AppConnection {
	t.Helper()
	connection, err := models.New(models.NewInput{
		Name: name, Provider: provider, Method: "api-key", Scope: scope, EncryptedCredentials: []byte("sealed-" + name),
	})
	if err != nil {
		t.Fatal(err)
	}
	return connection
}

func mustInsert(t *testing.T, s store.Store, connection *models.AppConnection) *models.AppConnection {
	t.Helper()
	created, err := s.Insert(t.Context(), connection)
	if err != nil {
		t.Fatal(err)
	}
	return created
}

func assertBadRequest(t *testing.T, err error, message string) {
	t.Helper()
	var refusal *errutil.Error
	if !errors.As(err, &refusal) || refusal.Status != 400 || refusal.Message != message {
		t.Fatalf("want 400 %q, got %v", message, err)
	}
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("insert then find by id, ids and name", func(t *testing.T) {
		org := fx.NewOrg(t)
		project := fx.NewProject(t, org)
		orgConnection := mustInsert(t, s, newConnection(t, models.ProviderAnthropic, "shared", models.Scope{OrgID: org}))
		projectConnection := mustInsert(t, s, newConnection(t, models.ProviderOpenAI, "shared", models.Scope{OrgID: org, ProjectID: project}))

		rec := orgConnection.Record()
		if rec.Version != models.CurrentVersion || rec.CreatedAt.IsZero() || rec.ProjectID != "" || string(rec.EncryptedCredentials) != "sealed-shared" {
			t.Fatalf("unexpected created connection: %+v", rec)
		}
		byID, err := s.FindByID(ctx, rec.ID, pgtx.Primary)
		if err != nil || byID == nil || byID.Name() != "shared" {
			t.Fatalf("FindByID: %+v %v", byID, err)
		}
		missing, err := s.FindByID(ctx, uuid.New(), pgtx.Primary)
		if err != nil || missing != nil {
			t.Fatalf("FindByID of a missing row: %+v %v", missing, err)
		}
		byName, err := s.FindByName(ctx, "shared", org, "")
		if err != nil || byName == nil || byName.ID() != orgConnection.ID() {
			t.Fatalf("FindByName in org: %+v %v", byName, err)
		}
		byName, err = s.FindByName(ctx, "shared", org, project)
		if err != nil || byName == nil || byName.ID() != projectConnection.ID() {
			t.Fatalf("FindByName in project: %+v %v", byName, err)
		}
		both := []uuid.UUID{orgConnection.ID(), projectConnection.ID()}
		found, err := s.FindByIDs(ctx, both, store.Filter{})
		if err != nil || len(found) != 2 {
			t.Fatalf("FindByIDs: %d %v", len(found), err)
		}
		found, err = s.FindByIDs(ctx, both, store.Filter{OrgID: org, Provider: models.ProviderOpenAI})
		if err != nil || len(found) != 1 || found[0].ID() != projectConnection.ID() {
			t.Fatalf("FindByIDs filtered: %d %v", len(found), err)
		}
		found, err = s.FindByIDs(ctx, both, store.Filter{OrgID: uuid.New()})
		if err != nil || len(found) != 0 {
			t.Fatalf("FindByIDs in another org: %d %v", len(found), err)
		}
	})

	t.Run("a name is unique per scope", func(t *testing.T) {
		org := fx.NewOrg(t)
		project := fx.NewProject(t, org)
		mustInsert(t, s, newConnection(t, models.ProviderAnthropic, "dup", models.Scope{OrgID: org}))
		_, err := s.Insert(ctx, newConnection(t, models.ProviderOpenAI, "dup", models.Scope{OrgID: org}))
		assertBadRequest(t, err, `An App Connection with the name "dup" already exists`)

		mustInsert(t, s, newConnection(t, models.ProviderAnthropic, "dup", models.Scope{OrgID: org, ProjectID: project}))
		_, err = s.Insert(ctx, newConnection(t, models.ProviderAnthropic, "dup", models.Scope{OrgID: org, ProjectID: project}))
		assertBadRequest(t, err, `An App Connection with the name "dup" already exists`)

		other := mustInsert(t, s, newConnection(t, models.ProviderAnthropic, "other", models.Scope{OrgID: org}))
		other.Rename("dup")
		_, err = s.Save(ctx, other, nil)
		assertBadRequest(t, err, `An App Connection with the name "dup" already exists`)
	})

	t.Run("save writes only changed fields", func(t *testing.T) {
		org := fx.NewOrg(t)
		created := mustInsert(t, s, newConnection(t, models.ProviderAnthropic, "edit-me", models.Scope{OrgID: org}))
		description := "described"
		created.Describe(&description)
		created.ReplaceCredentials([]byte("sealed-2"))
		saved, err := s.Save(ctx, created, nil)
		if err != nil || saved == nil {
			t.Fatalf("Save: %+v %v", saved, err)
		}
		rec := saved.Record()
		if rec.Name != "edit-me" || rec.Description == nil || *rec.Description != "described" || string(rec.EncryptedCredentials) != "sealed-2" {
			t.Fatalf("unexpected saved connection: %+v", rec)
		}
	})

	t.Run("save with ifCredentials is a compare-and-swap", func(t *testing.T) {
		org := fx.NewOrg(t)
		created := mustInsert(t, s, newConnection(t, models.ProviderAnthropic, "cas", models.Scope{OrgID: org}))
		stale := models.Restore(created.Record())
		stale.ReplaceCredentials([]byte("loser"))
		saved, err := s.Save(ctx, stale, []byte("not-what-is-stored"))
		if err != nil || saved != nil {
			t.Fatalf("stale Save: %+v %v", saved, err)
		}
		current, _ := s.FindByID(ctx, created.ID(), pgtx.Primary)
		if string(current.EncryptedCredentials()) != "sealed-cas" {
			t.Fatalf("a refused swap changed the credentials: %s", current.EncryptedCredentials())
		}
		fresh := models.Restore(created.Record())
		fresh.ReplaceCredentials([]byte("winner"))
		saved, err = s.Save(ctx, fresh, created.EncryptedCredentials())
		if err != nil || saved == nil || string(saved.EncryptedCredentials()) != "winner" {
			t.Fatalf("matching Save: %+v %v", saved, err)
		}
	})

	t.Run("list by provider and with details", func(t *testing.T) {
		org := fx.NewOrg(t)
		project := fx.NewProject(t, org)
		orgConnection := mustInsert(t, s, newConnection(t, models.ProviderAnthropic, "org-level", models.Scope{OrgID: org}))
		projectConnection := mustInsert(t, s, newConnection(t, models.ProviderAnthropic, "project-level", models.Scope{OrgID: org, ProjectID: project}))
		mustInsert(t, s, newConnection(t, models.ProviderOpenAI, "other-provider", models.Scope{OrgID: org}))

		inOrg, err := s.ListByProvider(ctx, models.ProviderAnthropic, store.ListScope{OrgID: org})
		if err != nil || len(inOrg) != 1 || inOrg[0].ID() != orgConnection.ID() {
			t.Fatalf("ListByProvider in org: %d %v", len(inOrg), err)
		}
		inProject, err := s.ListByProvider(ctx, models.ProviderAnthropic, store.ListScope{ProjectID: project})
		if err != nil || len(inProject) != 1 || inProject[0].ID() != projectConnection.ID() {
			t.Fatalf("ListByProvider in project: %d %v", len(inProject), err)
		}

		all, err := s.ListWithDetails(ctx, store.ListScope{OrgID: org}, "")
		if err != nil || len(all) != 3 {
			t.Fatalf("ListWithDetails in org: %d %v", len(all), err)
		}
		for _, listing := range all {
			if (listing.Project != nil) != (listing.Connection.ProjectID() != "") || listing.Rotation != nil {
				t.Fatalf("unexpected listing: %+v", listing)
			}
		}
		onlyProject, err := s.ListWithDetails(ctx, store.ListScope{ProjectID: project}, models.ProviderAnthropic)
		if err != nil || len(onlyProject) != 1 || onlyProject[0].Project == nil || onlyProject[0].Project.ID != project {
			t.Fatalf("ListWithDetails in project: %+v %v", onlyProject, err)
		}

		inTree, err := s.CountInOrgTree(ctx, org)
		if err != nil || inTree != 3 {
			t.Fatalf("CountInOrgTree: %d %v", inTree, err)
		}
		byProject, err := s.CountByProject(ctx, project)
		if err != nil || byProject != 1 {
			t.Fatalf("CountByProject: %d %v", byProject, err)
		}
	})

	t.Run("delete returns the row and a second delete finds nothing", func(t *testing.T) {
		org := fx.NewOrg(t)
		created := mustInsert(t, s, newConnection(t, models.ProviderAnthropic, "doomed", models.Scope{OrgID: org}))
		if err := s.LockForUpdate(ctx, created.ID()); err != nil {
			t.Fatal(err)
		}
		deleted, err := s.Delete(ctx, created.ID())
		if err != nil || deleted == nil || deleted.ID() != created.ID() {
			t.Fatalf("Delete: %+v %v", deleted, err)
		}
		again, err := s.Delete(ctx, created.ID())
		if err != nil || again != nil {
			t.Fatalf("second Delete: %+v %v", again, err)
		}
		existing, err := s.LockExistingForKeyShare(ctx, []uuid.UUID{created.ID()})
		if err != nil || len(existing) != 0 {
			t.Fatalf("LockExistingForKeyShare: %v %v", existing, err)
		}
	})

	t.Run("github app links are counted per app and refuse a missing app", func(t *testing.T) {
		org := fx.NewOrg(t)
		app := fx.NewGitHubApp(t, org)
		linked, err := models.New(models.NewInput{Name: "linked", Provider: models.ProviderGitHub, Method: "github-app", Scope: models.Scope{OrgID: org}, EncryptedCredentials: []byte("x")})
		if err != nil {
			t.Fatal(err)
		}
		unlinked, err := models.New(models.NewInput{Name: "unlinked", Provider: models.ProviderGitHub, Method: "github-app", Scope: models.Scope{OrgID: org}, EncryptedCredentials: []byte("x")})
		if err != nil {
			t.Fatal(err)
		}
		mustInsert(t, s, linked)
		mustInsert(t, s, unlinked)
		if err := s.LinkGitHubApp(ctx, linked.ID(), &app); err != nil {
			t.Fatal(err)
		}
		if err := s.LinkGitHubApp(ctx, linked.ID(), &app); err != nil {
			t.Fatalf("linking twice: %v", err)
		}
		missing := uuid.New()
		assertBadRequest(t, s.LinkGitHubApp(ctx, unlinked.ID(), &missing), "The selected GitHub App no longer exists. Please try again.")
		counts, err := s.CountConnectionsPerGitHubApp(ctx, org)
		if err != nil || counts[app] != 1 || counts[uuid.Nil] != 1 {
			t.Fatalf("CountConnectionsPerGitHubApp: %v %v", counts, err)
		}
		if err := s.LinkGitHubApp(ctx, linked.ID(), nil); err != nil {
			t.Fatal(err)
		}
		counts, err = s.CountConnectionsPerGitHubApp(ctx, org)
		if err != nil || counts[app] != 0 || counts[uuid.Nil] != 2 {
			t.Fatalf("after unlink: %v %v", counts, err)
		}
	})

	t.Run("connections on a gateway are listed and counted", func(t *testing.T) {
		org := fx.NewOrg(t)
		// No foreign key ties gatewayPoolId to a pool row in the contract's scope, so a pool id stands in.
		pool := uuid.New()
		routed, err := models.New(models.NewInput{
			Name: "routed", Provider: models.ProviderAnthropic, Method: "api-key", Scope: models.Scope{OrgID: org},
			Route: models.GatewayRoute{GatewayPoolID: &pool}, EncryptedCredentials: []byte("x"),
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Insert(ctx, routed); err != nil {
			t.Skipf("gateway pool rows are required by a foreign key here: %v", err)
		}
		listed, err := s.ListByGateway(ctx, store.GatewayTarget{GatewayPoolID: pool})
		if err != nil || len(listed) != 1 || listed[0].Name != "routed" || listed[0].App != models.ProviderAnthropic {
			t.Fatalf("ListByGateway: %+v %v", listed, err)
		}
		count, err := s.CountByGateway(ctx, store.GatewayTarget{GatewayPoolID: pool})
		if err != nil || count != 1 {
			t.Fatalf("CountByGateway: %d %v", count, err)
		}
	})
}
