package models

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestGitHubAppScopeAndDeletion(t *testing.T) {
	project := uuid.NewString()
	record := &GitHubAppRecord{Scope: Scope{OrgID: uuid.New(), ProjectID: project}, Name: "demo", Host: new("")}
	app := NewGitHubApp(record, "my-org")
	require.NotEqual(t, uuid.Nil, app.ID())
	require.Equal(t, record.Scope, app.Scope())
	require.Equal(t, "my-org", *app.Record().Owner)
	require.Nil(t, app.Record().Host)
	require.Equal(t, GitHubCloud, app.Record().InstanceType)
	require.NoError(t, app.AssertUsableFrom(&project))
	require.NoError(t, app.AssertUsableFrom(nil))
	require.ErrorContains(t, app.AssertUsableFrom(new(uuid.NewString())), "not found in this project.")
	require.ErrorContains(t, app.AssertUsableFrom(new("")), "not found in this organization.")
	require.NoError(t, app.AssertDeletable(0))
	require.ErrorContains(t, app.AssertDeletable(1), "in use by 1 connection.")
	require.ErrorContains(t, app.AssertDeletable(2), "in use by 2 connections.")
	require.Equal(t, record.Scope, app.Scope())

	record.Scope.ProjectID = ""
	record.InstanceType = GitHubServer
	orgApp := NewGitHubApp(record, "")
	require.Nil(t, orgApp.Record().Owner)
	require.Equal(t, GitHubServer, orgApp.Record().InstanceType)
	require.NoError(t, orgApp.AssertUsableFrom(new("")))
	require.NoError(t, orgApp.AssertUsableFrom(&project))
}
