//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectmember/store"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestClearAgentVaultPersonalValuesKeepsValuesOfAdmins(t *testing.T) {
	db := pgtest.New(t)
	f := fixtures{t: t, db: db}
	org := f.NewOrg()
	project := f.NewProject(org)
	removed, admin := f.NewUser("removed-"+uuid.NewString()), f.NewUser("admin-"+uuid.NewString())
	f.AddMember(project, admin, "admin")
	serviceID := f.insert(`INSERT INTO agent_vault_services (name, type, "hostPattern", "credentialType", "credentialConfig", "projectId")
		VALUES ('svc', 'http', 'api.example.com', 'bearer', '{}', $1) RETURNING id::text`, project)
	for _, user := range []uuid.UUID{removed, admin} {
		f.insert(`INSERT INTO agent_vault_personal_values ("serviceId", field, "encryptedValue", "userId")
			VALUES ($1, 'credential-value', '\x00', $2) RETURNING id::text`, serviceID, user)
	}

	runner := pgtx.NewRunner(db, store.NewRemovalCleanup)
	err := runner.Run(context.Background(), func(ctx context.Context, c *store.RemovalCleanup, _ *pgtx.Tx) error {
		return c.ClearAgentVaultPersonalValues(ctx, project, []uuid.UUID{removed, admin}, nil)
	})
	if err != nil {
		t.Fatal(err)
	}
	var left []string
	rows, err := db.Primary().Query(context.Background(), `SELECT "userId"::text FROM agent_vault_personal_values WHERE "serviceId" = $1`, serviceID)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		left = append(left, id)
	}
	if len(left) != 1 || left[0] != admin.String() {
		t.Fatalf("expected only the admin's value to remain, got %v", left)
	}
}
