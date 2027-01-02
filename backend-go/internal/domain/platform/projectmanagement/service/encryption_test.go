package service_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	pmtest "github.com/infisical/api/internal/domain/platform/projectmanagement/testing"
)

func TestProjectEncryption_KeyAccessAndSwitch(t *testing.T) {
	f := pmtest.NewEncryptionFixture(t)
	s, ctx, id := f.Management, t.Context(), f.Project.ID()
	f.MembershipRole = ""
	_, err := s.GetKMSKey(ctx, f.Actor, id)
	require.ErrorContains(t, err, "You are not a member")
	require.Empty(t, f.Calls)
	f.MembershipRole = "viewer"
	key, err := s.GetKMSKey(ctx, f.Actor, id)
	require.NoError(t, err)
	require.Equal(t, f.Internal, key)
	_, err = s.UpdateKMSKey(ctx, f.Actor, id, &f.External.ID)
	require.ErrorContains(t, err, "You are not allowed to edit on kms")
	require.Equal(t, []string{"current"}, f.Calls)
	require.Equal(t, f.Internal, f.Current)
	f.MembershipRole = "admin"
	f.ExternalKMS = false
	key, err = s.UpdateKMSKey(ctx, f.Actor, id, &f.External.ID)
	require.NoError(t, err)
	require.Equal(t, f.External, key)
	current, err := s.GetKMSKey(ctx, f.Actor, id)
	require.NoError(t, err)
	require.Equal(t, f.External, current)
	key, err = s.UpdateKMSKey(ctx, f.Actor, id, nil)
	require.NoError(t, err)
	require.Equal(t, f.Internal, key)
	require.Zero(t, f.PlanReads)
}

func TestProjectEncryption_BackupPermissionBeforePlanAndMutation(t *testing.T) {
	f := pmtest.NewEncryptionFixture(t)
	s, ctx, id := f.Management, t.Context(), f.Project.ID()
	f.Current = f.External
	f.ExternalKMS = false
	f.MembershipRole = "viewer"
	_, err := s.LoadKMSBackup(ctx, f.Actor, id, pmtest.BackupFixture)
	require.ErrorContains(t, err, "You are not allowed to edit on kms")
	require.Zero(t, f.PlanReads)
	f.MembershipRole = "admin"
	_, err = s.GetKMSBackup(ctx, f.Actor, id)
	require.EqualError(t, err, "Failed to get KMS backup due to plan restriction. Upgrade to the enterprise plan.")
	_, err = s.LoadKMSBackup(ctx, f.Actor, id, pmtest.BackupFixture)
	require.EqualError(t, err, "Failed to load KMS backup due to plan restriction. Upgrade to the enterprise plan.")
	require.Empty(t, f.Calls)
	require.Equal(t, f.External, f.Current)
	f.ExternalKMS = true
	blob, err := s.GetKMSBackup(ctx, f.Actor, id)
	require.NoError(t, err)
	require.Equal(t, pmtest.BackupFixture, blob)
	_, err = s.LoadKMSBackup(ctx, f.Actor, id, "")
	require.Error(t, err)
	require.Equal(t, f.External, f.Current)
	key, err := s.LoadKMSBackup(ctx, f.Actor, id, blob)
	require.NoError(t, err)
	require.Equal(t, f.Internal, key)
	require.Equal(t, []string{"export", "load", "load"}, f.Calls)
}
