package gatewaytest

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Fixtures create the rows of other domains the stores reference: real rows for Postgres, entries
// in the Fake for the in-memory stores.
type Fixtures struct {
	NewOrg func(t *testing.T) string
	// NewSubOrg creates an org under the root org.
	NewSubOrg func(t *testing.T, rootOrgID string) string
	// NewIdentity creates a machine identity in the org and returns its id and name.
	NewIdentity func(t *testing.T, orgID string) (id, name string)
}

// FakeFixtures are the Fixtures over a Fake.
func FakeFixtures(f *Fake) Fixtures {
	return Fixtures{
		NewOrg:    func(*testing.T) string { return f.AddOrg("org-"+uuid.NewString(), "") },
		NewSubOrg: func(_ *testing.T, root string) string { return f.AddOrg("sub-"+uuid.NewString(), root) },
		NewIdentity: func(*testing.T, string) (string, string) {
			name := "identity-" + uuid.NewString()
			return f.AddIdentity(name), name
		},
	}
}

func ptr[T any](v T) *T { return &v }

func mustBadRequest(t *testing.T, err error, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Status != 400 || apiErr.Message != message {
		t.Fatalf("want 400 %q, got %v", message, err)
	}
}

func insertGateway(t *testing.T, s store.Gateways, orgID, name string) *models.Gateway {
	t.Helper()
	gateway, err := models.NewGateway(models.NewGatewayInput{OrgID: orgID, Name: name}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	inserted, err := s.Insert(t.Context(), gateway)
	if err != nil {
		t.Fatal(err)
	}
	return inserted
}

func reload(t *testing.T, s store.Gateways, id string) models.GatewayRecord {
	t.Helper()
	gateway, err := s.FindByID(t.Context(), id, pgtx.Primary)
	if err != nil || gateway == nil {
		t.Fatalf("reload gateway %s: %+v %v", id, gateway, err)
	}
	return gateway.Record()
}

// connect gives the gateway a relay-less direct transport whose last probe was `ago` ago, with a 180s TTL.
func connect(t *testing.T, s store.Gateways, gateway *models.Gateway, ago time.Duration) {
	t.Helper()
	ctx := t.Context()
	if ok, err := s.WriteTransports(ctx, gateway.ID(), gateway.TokenVersion(), store.TransportWrite{DirectAddress: ptr("gw.internal:8443")}); err != nil || !ok {
		t.Fatalf("WriteTransports: %v %v", ok, err)
	}
	if err := s.RecordProbe(ctx, gateway.ID(), store.Probe{Transport: models.TransportDirect, At: time.Now().Add(-ago), HeartbeatTTL: 180}); err != nil {
		t.Fatal(err)
	}
}

// RunGatewayStoreContract is the behaviour every store.Gateways must have.
func RunGatewayStoreContract(t *testing.T, s store.Gateways, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("insert then find", func(t *testing.T) {
		org := fx.NewOrg(t)
		gateway := insertGateway(t, s, org, "gw")
		rec := gateway.Record()
		if rec.TokenVersion != 0 || rec.Heartbeat != nil || rec.CreatedAt.IsZero() {
			t.Fatalf("unexpected gateway: %+v", rec)
		}
		for name, find := range map[string]func() (*models.Gateway, error){
			"FindByID":   func() (*models.Gateway, error) { return s.FindByID(ctx, rec.ID, pgtx.Primary) },
			"FindInOrg":  func() (*models.Gateway, error) { return s.FindInOrg(ctx, rec.ID, org) },
			"FindByName": func() (*models.Gateway, error) { return s.FindByName(ctx, org, "gw") },
		} {
			if got, err := find(); err != nil || got == nil || got.ID() != rec.ID {
				t.Errorf("%s: %+v %v", name, got, err)
			}
		}
		withOrg, err := s.FindWithOrgName(ctx, rec.ID, pgtx.Primary)
		if err != nil || withOrg == nil || withOrg.OrgName == "" || withOrg.Gateway.ID() != rec.ID {
			t.Errorf("FindWithOrgName: %+v %v", withOrg, err)
		}
		if got, err := s.FindInOrg(ctx, rec.ID, fx.NewOrg(t)); got != nil || err != nil {
			t.Errorf("FindInOrg in another org: %+v %v", got, err)
		}
	})

	t.Run("missing and malformed ids are nil without error", func(t *testing.T) {
		org := fx.NewOrg(t)
		for _, id := range []string{uuid.NewString(), "not-a-uuid"} {
			if got, err := s.FindByID(ctx, id, pgtx.Replica); got != nil || err != nil {
				t.Errorf("FindByID(%s): %+v %v", id, got, err)
			}
			if got, err := s.FindWithOrgName(ctx, id, pgtx.Replica); got != nil || err != nil {
				t.Errorf("FindWithOrgName(%s): %+v %v", id, got, err)
			}
			if got, err := s.Rename(ctx, id, "x"); got != nil || err != nil {
				t.Errorf("Rename(%s): %+v %v", id, got, err)
			}
			if got, err := s.Delete(ctx, id); got != nil || err != nil {
				t.Errorf("Delete(%s): %+v %v", id, got, err)
			}
			if got, err := s.BumpTokenVersion(ctx, id); got != nil || err != nil {
				t.Errorf("BumpTokenVersion(%s): %v %v", id, got, err)
			}
			if ok, err := s.WriteTransports(ctx, id, 0, store.TransportWrite{}); ok || err != nil {
				t.Errorf("WriteTransports(%s): %v %v", id, ok, err)
			}
		}
		if got, err := s.FindByName(ctx, org, "nope"); got != nil || err != nil {
			t.Errorf("FindByName: %+v %v", got, err)
		}
	})

	t.Run("a name is unique per org", func(t *testing.T) {
		org, other := fx.NewOrg(t), fx.NewOrg(t)
		insertGateway(t, s, org, "gw")
		insertGateway(t, s, other, "gw")
		second := insertGateway(t, s, org, "gw-2")

		duplicate, _ := models.NewGateway(models.NewGatewayInput{OrgID: org, Name: "gw"}, time.Now())
		_, err := s.Insert(ctx, duplicate)
		mustBadRequest(t, err, `A gateway named "gw" already exists`)
		_, err = s.Rename(ctx, second.ID(), "gw")
		mustBadRequest(t, err, `A gateway named "gw" already exists`)
		if reload(t, s, second.ID()).Name != "gw-2" {
			t.Error("a refused rename must leave the name unchanged")
		}

		renamed, err := s.Rename(ctx, second.ID(), "gw-3")
		if err != nil || renamed == nil || renamed.Name() != "gw-3" {
			t.Fatalf("Rename: %+v %v", renamed, err)
		}
	})

	t.Run("upsert for identity keeps the row's id and token version", func(t *testing.T) {
		org := fx.NewOrg(t)
		identity, identityName := fx.NewIdentity(t, org)
		first, _ := models.NewGateway(models.NewGatewayInput{OrgID: org, Name: "legacy", IdentityID: &identity, DirectAddress: ptr("a.internal:1")}, time.Now())
		created, err := s.UpsertForIdentity(ctx, first)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.BumpTokenVersion(ctx, created.ID()); err != nil {
			t.Fatal(err)
		}
		again, _ := models.NewGateway(models.NewGatewayInput{OrgID: org, Name: "legacy-renamed", IdentityID: &identity, DirectAddress: ptr("b.internal:2")}, time.Now())
		updated, err := s.UpsertForIdentity(ctx, again)
		if err != nil {
			t.Fatal(err)
		}
		rec := updated.Record()
		if rec.ID != created.ID() || rec.TokenVersion != 1 || rec.Name != "legacy-renamed" || rec.DirectAddress == nil || *rec.DirectAddress != "b.internal:2" {
			t.Fatalf("unexpected upserted gateway: %+v", rec)
		}
		byIdentity, err := s.FindByIdentity(ctx, identity, "")
		if err != nil || byIdentity == nil || byIdentity.ID() != created.ID() {
			t.Fatalf("FindByIdentity: %+v %v", byIdentity, err)
		}
		if got, _ := s.FindByIdentity(ctx, identity, fx.NewOrg(t)); got != nil {
			t.Error("FindByIdentity must scope to the org when one is given")
		}
		list, err := s.ListByOrg(ctx, org)
		if err != nil || len(list) != 1 || list[0].Identity == nil || list[0].Identity.Name != identityName {
			t.Fatalf("ListByOrg: %+v %v", list, err)
		}

		insertGateway(t, s, org, "taken")
		clash, _ := models.NewGateway(models.NewGatewayInput{OrgID: org, Name: "taken", IdentityID: &identity}, time.Now())
		_, err = s.UpsertForIdentity(ctx, clash)
		mustBadRequest(t, err, "A gateway with this name already exists")
	})

	t.Run("write transports only at the expected token version", func(t *testing.T) {
		gateway := insertGateway(t, s, fx.NewOrg(t), "gw")
		now := time.Now()
		ok, err := s.WriteTransports(ctx, gateway.ID(), 0, store.TransportWrite{
			DirectAddress: ptr("gw.internal:8443"), DirectHeartbeat: &now, WriteCLIVersion: true, CLIVersion: ptr("0.43.0"), CLIVersionReportedAt: &now,
		})
		if err != nil || !ok {
			t.Fatalf("WriteTransports: %v %v", ok, err)
		}
		rec := reload(t, s, gateway.ID())
		if rec.DirectAddress == nil || rec.DirectHeartbeat == nil || rec.CLIVersion == nil || *rec.CLIVersion != "0.43.0" {
			t.Fatalf("unexpected gateway: %+v", rec)
		}

		version, err := s.BumpTokenVersion(ctx, gateway.ID())
		if err != nil || version == nil || *version != 1 {
			t.Fatalf("BumpTokenVersion: %v %v", version, err)
		}
		ok, err = s.WriteTransports(ctx, gateway.ID(), 0, store.TransportWrite{DirectAddress: ptr("evil.internal:1")})
		if err != nil || ok {
			t.Fatalf("a write at a stale token version must not match: %v %v", ok, err)
		}
		rec = reload(t, s, gateway.ID())
		if *rec.DirectAddress != "gw.internal:8443" || rec.DirectHeartbeat != nil || rec.Heartbeat != nil || rec.HeartbeatTTL != nil {
			t.Fatalf("the stale write must change nothing, and the bump must clear the probes: %+v", rec)
		}

		// Without WriteCLIVersion the reported version stays.
		if ok, err = s.WriteTransports(ctx, gateway.ID(), 1, store.TransportWrite{}); err != nil || !ok {
			t.Fatalf("WriteTransports: %v %v", ok, err)
		}
		rec = reload(t, s, gateway.ID())
		if rec.DirectAddress != nil || rec.CLIVersion == nil {
			t.Fatalf("unexpected gateway: %+v", rec)
		}
	})

	t.Run("record probe, agent report, pam session key, clear transports", func(t *testing.T) {
		gateway := insertGateway(t, s, fx.NewOrg(t), "gw")
		connect(t, s, gateway, time.Minute)
		rec := reload(t, s, gateway.ID())
		if rec.DirectHeartbeat == nil || rec.Heartbeat != nil || rec.HeartbeatTTL == nil || *rec.HeartbeatTTL != 180 {
			t.Fatalf("a direct probe writes directHeartbeat and the TTL: %+v", rec)
		}
		if !models.RestoreGateway(rec).IsReachable(time.Now()) {
			t.Fatal("want a reachable gateway")
		}
		if err := s.RecordProbe(ctx, gateway.ID(), store.Probe{At: time.Now(), HeartbeatTTL: 0}); err != nil {
			t.Fatal(err)
		}
		after := reload(t, s, gateway.ID())
		if *after.HeartbeatTTL != 0 || !after.DirectHeartbeat.Equal(*rec.DirectHeartbeat) {
			t.Fatalf("a probe with no transport writes only the TTL: %+v", after)
		}

		reportedAt := time.Now()
		if err := s.SaveAgentReport(ctx, gateway.ID(), store.AgentReport{Capabilities: []byte(`{"pam":true}`), CLIVersionReportedAt: &reportedAt}); err != nil {
			t.Fatal(err)
		}
		if err := s.SaveEncryptedPamSessionKey(ctx, gateway.ID(), []byte("ciphertext")); err != nil {
			t.Fatal(err)
		}
		if err := s.ClearTransports(ctx, gateway.ID()); err != nil {
			t.Fatal(err)
		}
		after = reload(t, s, gateway.ID())
		if len(after.Capabilities) == 0 || after.CLIVersion != nil || after.CLIVersionReportedAt == nil ||
			string(after.EncryptedPamSessionKey) != "ciphertext" || after.DirectAddress != nil || after.RelayID != nil {
			t.Fatalf("unexpected gateway: %+v", after)
		}
	})

	t.Run("lists and counts", func(t *testing.T) {
		root := fx.NewOrg(t)
		sub := fx.NewSubOrg(t, root)
		a, b := insertGateway(t, s, root, "a"), insertGateway(t, s, root, "b")
		insertGateway(t, s, sub, "c")
		insertGateway(t, s, fx.NewOrg(t), "elsewhere")

		list, err := s.ListByOrg(ctx, root)
		if err != nil || len(list) != 2 || list[0].Identity != nil {
			t.Fatalf("ListByOrg: %+v %v", list, err)
		}
		byIDs, err := s.ListByIDs(ctx, root, []string{a.ID(), uuid.NewString(), "not-a-uuid"}, pgtx.Replica)
		if err != nil || len(byIDs) != 1 || byIDs[0].ID() != a.ID() {
			t.Fatalf("ListByIDs: %+v %v", byIDs, err)
		}
		if none, err := s.ListByIDs(ctx, fx.NewOrg(t), []string{b.ID()}, pgtx.Primary); err != nil || len(none) != 0 {
			t.Fatalf("ListByIDs must scope to the org: %+v %v", none, err)
		}
		for _, org := range []string{root, sub} {
			if count, err := s.CountInOrgTree(ctx, org); err != nil || count != 3 {
				t.Errorf("CountInOrgTree(%s) = %d %v, want 3 across the root and its sub-org", org, count, err)
			}
		}
	})

	t.Run("delete", func(t *testing.T) {
		gateway := insertGateway(t, s, fx.NewOrg(t), "gw")
		deleted, err := s.Delete(ctx, gateway.ID())
		if err != nil || deleted == nil || deleted.ID() != gateway.ID() {
			t.Fatalf("Delete: %+v %v", deleted, err)
		}
		if got, _ := s.FindByID(ctx, gateway.ID(), pgtx.Primary); got != nil {
			t.Fatal("the gateway must be gone")
		}
	})

	t.Run("offline alerts are listed once due and claimed once", func(t *testing.T) {
		org := fx.NewOrg(t)
		down, up, neverProbed := insertGateway(t, s, org, "down"), insertGateway(t, s, org, "up"), insertGateway(t, s, org, "never-probed")
		connect(t, s, down, 10*time.Minute)
		connect(t, s, up, time.Minute)

		due, err := s.ListOfflineDue(ctx)
		if err != nil {
			t.Fatal(err)
		}
		dueIDs := map[string]bool{}
		for _, candidate := range due {
			dueIDs[candidate.ID] = true
		}
		if !dueIDs[down.ID()] || dueIDs[up.ID()] || dueIDs[neverProbed.ID()] {
			t.Fatalf("only the down gateway is due: %+v", due)
		}

		ids := []string{down.ID(), up.ID(), neverProbed.ID(), "not-a-uuid"}
		claims := claim(ctx, t, s, ids)
		if len(claims) != 1 || claims[0].ID != down.ID() || claims[0].OrgID != org || claims[0].Name != "down" || claims[0].LastSeenAt.IsZero() {
			t.Fatalf("ClaimOfflineAlerts: %+v", claims)
		}
		if reload(t, s, down.ID()).HealthAlertedAt == nil || reload(t, s, up.ID()).HealthAlertedAt != nil {
			t.Fatal("only the claimed gateway is stamped")
		}
		if again := claim(ctx, t, s, ids); len(again) != 0 {
			t.Fatalf("a second claim in the same outage must take nothing: %+v", again)
		}

		// A connect that clears a heartbeat newer than the alert re-arms it.
		if ok, err := s.WriteTransports(ctx, down.ID(), 0, store.TransportWrite{DirectAddress: ptr("gw.internal:8443"), RearmOfflineAlert: true}); err != nil || !ok {
			t.Fatalf("WriteTransports: %v %v", ok, err)
		}
		if reload(t, s, down.ID()).HealthAlertedAt != nil {
			t.Fatal("RearmOfflineAlert must clear healthAlertedAt")
		}
	})

	t.Run("usage by root org", func(t *testing.T) {
		root := fx.NewOrg(t)
		sub := fx.NewSubOrg(t, root)
		reachable, unreported := insertGateway(t, s, root, "reachable"), insertGateway(t, s, sub, "unreported")
		insertGateway(t, s, sub, "unknown")
		connect(t, s, reachable, time.Minute)
		now := time.Now()
		if err := s.SaveAgentReport(ctx, reachable.ID(), store.AgentReport{CLIVersion: ptr("0.43.0"), CLIVersionReportedAt: &now}); err != nil {
			t.Fatal(err)
		}
		if err := s.SaveAgentReport(ctx, unreported.ID(), store.AgentReport{CLIVersionReportedAt: &now}); err != nil {
			t.Fatal(err)
		}

		all, err := s.ListUsageByRootOrg(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var usage *store.RootOrgUsage
		for i := range all {
			if all[i].RootOrgID == root {
				usage = &all[i]
			}
			if all[i].RootOrgID == sub {
				t.Fatal("a sub-org's gateways count under its root")
			}
		}
		if usage == nil {
			t.Fatal("no usage row for the root org")
		}
		if len(usage.CLIVersions) != 1 || usage.CLIVersions[0] != "0.43.0" {
			t.Fatalf("CLIVersions: %v", usage.CLIVersions)
		}
		if usage.Gateways != 3 || usage.ReachableGateways != 1 || usage.DirectOnlyGateways != 1 ||
			usage.RelayOnlyGateways != 0 || usage.DirectAndRelayGateways != 0 ||
			usage.GatewaysWithUnreportedCLIVersion != 1 || usage.GatewaysWithUnknownCLIVersion != 1 {
			t.Fatalf("unexpected usage: %+v", *usage)
		}
	})
}

func claim(ctx context.Context, t *testing.T, s store.Gateways, ids []string) []store.OfflineClaim {
	t.Helper()
	claims, err := s.ClaimOfflineAlerts(ctx, ids)
	if err != nil {
		t.Fatal(err)
	}
	return claims
}
