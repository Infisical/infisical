package projectmanagementtest

import (
	"context"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/platform/errutil"
)

const BackupFixture = "test-backup"

type EncryptionFixture struct {
	*RoleFixture
	Current     service.ProjectKMSKey
	Internal    service.ProjectKMSKey
	External    service.ProjectKMSKey
	Calls       []string
	ExternalKMS bool
	PlanReads   int
	t           *testing.T
}

func NewEncryptionFixture(t *testing.T) *EncryptionFixture {
	t.Helper()
	f := &EncryptionFixture{
		RoleFixture: NewRoleFixture(t), t: t, ExternalKMS: true,
		Internal: service.ProjectKMSKey{ID: uuid.NewString(), Name: "internal"},
		External: service.ProjectKMSKey{ID: uuid.NewString(), Name: "aws", IsExternal: true},
	}
	f.Current = f.Internal
	f.Management = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Projects: f.Service, ProjectPermissions: f, Encryption: service.EncryptionDeps{Keys: f, Backups: f, Plan: f},
	})
	return f
}

func (f *EncryptionFixture) CurrentKey(context.Context, string) (service.ProjectKMSKey, error) {
	f.Calls = append(f.Calls, "current")
	return f.Current, nil
}

func (f *EncryptionFixture) SwitchKey(_ context.Context, _ string, id *string) (service.ProjectKMSKey, error) {
	f.Calls = append(f.Calls, "switch")
	if id == nil {
		f.Current = f.Internal
	} else if *id == f.External.ID {
		f.Current = f.External
	} else {
		return service.ProjectKMSKey{}, errutil.NotFound("KMS with ID '%s' not found", *id)
	}
	return f.Current, nil
}

func (f *EncryptionFixture) ExportBackup(context.Context, string) (string, error) {
	f.Calls = append(f.Calls, "export")
	return BackupFixture, nil
}

func (f *EncryptionFixture) LoadBackup(_ context.Context, _ string, backup string) (service.ProjectKMSKey, error) {
	f.Calls = append(f.Calls, "load")
	if backup != BackupFixture {
		return service.ProjectKMSKey{}, errutil.BadRequest("Invalid backup")
	}
	f.Current = f.Internal
	return f.Current, nil
}

func (f *EncryptionFixture) Plan(context.Context, uuid.UUID) *license.Plan {
	f.PlanReads++
	plan, err := license.RestorePlan(map[string]any{"externalKms": f.ExternalKMS})
	require.NoError(f.t, err)
	return plan
}
