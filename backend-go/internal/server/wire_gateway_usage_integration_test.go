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

func TestGatewayUsage_Gateway(t *testing.T) {
	db := pgtest.New(t)
	ctx := t.Context()
	orgID := pgtest.NewOrg(t, db)
	insert := func(what, query string, args ...any) string {
		t.Helper()
		var id string
		if err := db.Primary().QueryRow(ctx, query, args...).Scan(&id); err != nil {
			t.Fatalf("insert %s: %v", what, err)
		}
		return id
	}
	used := insert("gateway", `INSERT INTO gateways_v2 ("orgId", name) VALUES ($1, 'used') RETURNING id::text`, orgID)
	idle := insert("gateway", `INSERT INTO gateways_v2 ("orgId", name) VALUES ($1, 'idle') RETURNING id::text`, orgID)
	live := insert("project", `INSERT INTO projects (name, slug, "orgId", type) VALUES ('live', $1, $2, 'iac') RETURNING id`, "live-"+orgID, orgID)
	dying := insert("project", `INSERT INTO projects (name, slug, "orgId", type, "deleteAfter") VALUES ('dying', $1, $2, 'iac', now()) RETURNING id`, "dying-"+orgID, orgID)
	for _, project := range []string{live, dying} {
		insert("iac settings", `INSERT INTO iac_project_settings ("projectId", "orgId", "gatewayId") VALUES ($1, $2, $3) RETURNING "projectId"`, project, orgID, used)
	}
	insert("app connection", `INSERT INTO app_connections (name, app, method, "encryptedCredentials", "orgId", "gatewayId")
		VALUES ('conn', 'postgres', 'username-and-password', '\x00', $1, $2) RETURNING id::text`, orgID, used)
	template := insert("pam template", `INSERT INTO pam_account_templates ("projectId", name, type, "gatewayId") VALUES ($1, 'tpl', 'postgres', $2) RETURNING id::text`, live, used)
	// One account inherits the template's gateway, the other overrides it.
	insert("pam account", `INSERT INTO pam_accounts (name, "encryptedCredentials", "encryptedConnectionDetails", "templateId")
		VALUES ('inherits', '\x00', '\x00', $1) RETURNING id::text`, template)
	insert("pam account", `INSERT INTO pam_accounts (name, "encryptedCredentials", "encryptedConnectionDetails", "templateId", "gatewayId")
		VALUES ('overrides', '\x00', '\x00', $1, $2) RETURNING id::text`, template, idle)

	usage := gatewayUsage{db: db}
	counts, err := usage.CountForGateways(ctx, []string{used, idle})
	if err != nil {
		t.Fatalf("CountForGateways: %v", err)
	}
	if counts[used] != 4 || counts[idle] != 1 {
		t.Fatalf("counts = %v, want 4 for the used gateway (project, connection, template, account) and 1 for the other", counts)
	}

	resources, err := usage.ListForGateway(ctx, used)
	if err != nil {
		t.Fatalf("ListForGateway: %v", err)
	}
	if len(resources.IacProjects) != 1 || resources.IacProjects[0].ID != live {
		t.Fatalf("iac projects = %+v, want only the live project", resources.IacProjects)
	}
	if len(resources.AppConnections) != 1 || resources.AppConnections[0].Name != "conn" {
		t.Fatalf("app connections = %+v", resources.AppConnections)
	}
	if len(resources.PamAccounts) != 1 || resources.PamAccounts[0].Name != "inherits" || resources.PamAccounts[0].AccountType != "postgres" || resources.PamAccounts[0].FolderName != nil {
		t.Fatalf("pam accounts = %+v", resources.PamAccounts)
	}
	if len(resources.PamAccountTemplates) != 1 || resources.PamAccountTemplates[0].ID != template {
		t.Fatalf("pam templates = %+v", resources.PamAccountTemplates)
	}
	if len(resources.KubernetesAuths)+len(resources.PkiDiscoveryConfigs)+len(resources.DynamicSecrets) != 0 {
		t.Fatalf("unexpected resources: %+v", resources)
	}

	guarded, err := usage.ListAppConnectionsForGateway(ctx, used)
	if err != nil || len(guarded) != 1 {
		t.Fatalf("ListAppConnectionsForGateway = %+v, %v", guarded, err)
	}
	if projects, err := usage.ListIacProjectsForGateway(ctx, idle); err != nil || len(projects) != 0 {
		t.Fatalf("ListIacProjectsForGateway(idle) = %+v, %v", projects, err)
	}
}
