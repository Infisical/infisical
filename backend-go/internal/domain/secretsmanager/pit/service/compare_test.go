package service_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	commitmodels "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/service"
)

func (fx *historyFixture) compareInput() service.CompareInput {
	return service.CompareInput{ProjectID: fx.seed.ProjectID, CommitID: fx.seed.CommitID.String(), FolderID: fx.seed.FolderID.String()}
}

func TestCompareAttachesVersions(t *testing.T) {
	fx := setupHistory(t, true)
	from := commitmodels.Resource{Kind: commitmodels.ResourceSecret, ID: fx.seed.SecretID, VersionID: uuid.New(), Name: fx.seed.SecretKey, Version: 1}
	to := from
	to.VersionID, to.Version = uuid.New(), 2
	fx.states.diffs = []commitmodels.Difference{{Type: commitmodels.DiffUpdate, Resource: to, From: &from, CommitNumber: 1}}

	cmp, err := fx.svc.Compare(context.Background(), fx.actor, fx.compareInput())
	require.NoError(t, err)
	require.Equal(t, "dev", cmp.Environment)
	require.Len(t, cmp.Diffs, 1)
	require.Equal(t, fx.seed.FolderID, cmp.Diffs[0].FolderID)
	require.Len(t, cmp.Diffs[0].Changes, 1)
	require.Len(t, cmp.Diffs[0].Changes[0].SecretVersions, 2)
}

func TestCompareDropsUpdatesWithoutContentChange(t *testing.T) {
	fx := setupHistory(t, true)
	from := commitmodels.Resource{Kind: commitmodels.ResourceFolder, ID: fx.seed.ChangedFolder, VersionID: uuid.New(), Name: fx.seed.FolderName, Version: 1}
	to := from
	to.VersionID, to.Version = uuid.New(), 2
	fx.states.diffs = []commitmodels.Difference{{Type: commitmodels.DiffUpdate, Resource: to, From: &from, CommitNumber: 1}}

	cmp, err := fx.svc.Compare(context.Background(), fx.actor, fx.compareInput())
	require.NoError(t, err)
	require.Empty(t, cmp.Diffs[0].Changes)
}

func TestCompareRejected(t *testing.T) {
	ctx := context.Background()
	t.Run("commit of another folder", func(t *testing.T) {
		fx := setupHistory(t, true)
		in := fx.compareInput()
		other := uuid.New()
		in.FolderID = other.String()
		fx.svc = fx.withFolder(t, other)
		_, err := fx.svc.Compare(ctx, fx.actor, in)
		requireStatus(t, err, http.StatusBadRequest, "Commit with ID '"+in.CommitID+"' does not belong to folder with ID '"+in.FolderID+"'")
	})
	t.Run("unknown folder", func(t *testing.T) {
		fx := setupHistory(t, true)
		in := fx.compareInput()
		in.FolderID = uuid.NewString()
		_, err := fx.svc.Compare(ctx, fx.actor, in)
		requireStatus(t, err, http.StatusNotFound, "Folder with ID "+in.FolderID+" not found")
	})
	t.Run("without commit read permission", func(t *testing.T) {
		fx := setupHistory(t, false)
		_, err := fx.svc.Compare(ctx, fx.actor, fx.compareInput())
		requireStatus(t, err, http.StatusForbidden, "You are not allowed to read on commits")
	})
	t.Run("deep rollback is not ported", func(t *testing.T) {
		fx := setupHistory(t, true)
		in := fx.compareInput()
		in.DeepRollback = true
		_, err := fx.svc.Compare(ctx, fx.actor, in)
		requireStatusOnly(t, err, http.StatusNotImplemented)
	})
}
