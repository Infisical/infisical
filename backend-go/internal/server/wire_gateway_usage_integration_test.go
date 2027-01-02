//go:build integration

package server

import (
	"testing"

	"github.com/infisical/api/internal/platform/pg/pgtest"
)

func TestGatewayUsage_Pool(t *testing.T) {
	db := pgtest.New(t)
	ctx := t.Context()
	orgID := pgtest.NewOrg(t, db)
	var usedPool, idlePool, liveProject, dyingProject string
	for name, id := range map[string]*string{"used": &usedPool, "idle": &idlePool} {
		if err := db.Primary().QueryRow(ctx,
			`INSERT INTO gateway_pools ("orgId", name) VALUES ($1, $2) RETURNING id::text`, orgID, name).Scan(id); err != nil {
			t.Fatalf("insert pool: %v", err)
		}
	}
	for name, project := range map[string]struct {
		id          *string
		deleteAfter string
	}{"live": {&liveProject, "NULL"}, "dying": {&dyingProject, "now()"}} {
		if err := db.Primary().QueryRow(ctx,
			`INSERT INTO projects (name, slug, "orgId", type, "deleteAfter") VALUES ($1, $2, $3, 'iac', `+project.deleteAfter+`) RETURNING id`,
			name, name+"-"+orgID, orgID).Scan(project.id); err != nil {
			t.Fatalf("insert project: %v", err)
		}
		if _, err := db.Primary().Exec(ctx,
			`INSERT INTO iac_project_settings ("projectId", "orgId", "gatewayPoolId") VALUES ($1, $2, $3)`, *project.id, orgID, usedPool); err != nil {
			t.Fatalf("insert iac settings: %v", err)
		}
	}
	if _, err := db.Primary().Exec(ctx,
		`INSERT INTO app_connections (name, app, method, "encryptedCredentials", "orgId", "gatewayPoolId") VALUES ('conn', 'postgres', 'username-and-password', '\x00', $1, $2)`,
		orgID, usedPool); err != nil {
		t.Fatalf("insert app connection: %v", err)
	}

	usage := gatewayUsage{db: db}
	counts, err := usage.CountForPools(ctx, []string{usedPool, idlePool})
	if err != nil {
		t.Fatalf("CountForPools: %v", err)
	}
	if counts[usedPool] != 2 || counts[idlePool] != 0 {
		t.Fatalf("counts = %v, want 2 for the used pool (one live project, one connection) and 0 for the idle one", counts)
	}

	resources, err := usage.ListForPool(ctx, usedPool)
	if err != nil {
		t.Fatalf("ListForPool: %v", err)
	}
	if len(resources.IacProjects) != 1 || resources.IacProjects[0].ID != liveProject || resources.IacProjects[0].Name != "live" {
		t.Fatalf("iac projects = %+v, want only the live project", resources.IacProjects)
	}
	if len(resources.AppConnections) != 1 || resources.AppConnections[0].Name != "conn" || resources.AppConnections[0].ProjectID != nil {
		t.Fatalf("app connections = %+v", resources.AppConnections)
	}
	if len(resources.KubernetesAuths)+len(resources.PkiDiscoveryConfigs)+len(resources.DynamicSecrets) != 0 {
		t.Fatalf("unexpected resources: %+v", resources)
	}

	idle, err := usage.ListForPool(ctx, idlePool)
	if err != nil {
		t.Fatalf("ListForPool(idle): %v", err)
	}
	if len(idle.IacProjects)+len(idle.AppConnections) != 0 {
		t.Fatalf("idle pool resources = %+v", idle)
	}
}
