package awsiamusersecret

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

type fakeIAM struct {
	keys    []AccessKey
	deleted []string
	checked []Credential
	created int
}

func (f *fakeIAM) ListAccessKeys(context.Context, string) ([]AccessKey, error) {
	return append([]AccessKey(nil), f.keys...), nil
}

func (f *fakeIAM) CreateAccessKey(_ context.Context, userName string) (Credential, error) {
	f.created++
	id := "AKIA" + string(rune('A'+f.created))
	f.keys = append(f.keys, AccessKey{ID: id, CreatedAt: time.Now()})
	return Credential{AccessKeyID: id, SecretAccessKey: userName + "-secret"}, nil
}

func (f *fakeIAM) DeleteAccessKey(_ context.Context, _, id string) error {
	f.deleted = append(f.deleted, id)
	for i, k := range f.keys {
		if k.ID == id {
			f.keys = append(f.keys[:i], f.keys[i+1:]...)
			break
		}
	}
	return nil
}

func (f *fakeIAM) CheckKey(_ context.Context, c Credential) error {
	f.checked = append(f.checked, c)
	return nil
}

func newProvider(t *testing.T, iam IAM) *Provider {
	t.Helper()
	p, err := New(iam, json.RawMessage(`{"userName":"svc","region":"us-east-1"}`))
	require.NoError(t, err)
	return p
}

func TestIssue_CreatesKeyWithoutDeletingWhenUnderLimit(t *testing.T) {
	iam := &fakeIAM{keys: []AccessKey{{ID: "OLD", CreatedAt: time.Now().Add(-time.Hour)}}}
	raw, err := newProvider(t, iam).Issue(t.Context(), nil)
	require.NoError(t, err)
	require.JSONEq(t, `{"accessKeyId":"AKIAB","secretAccessKey":"svc-secret"}`, string(raw))
	require.Empty(t, iam.deleted)
}

func TestRotate_DeletesOldestKeyAtLimit(t *testing.T) {
	now := time.Now()
	iam := &fakeIAM{keys: []AccessKey{{ID: "NEWER", CreatedAt: now.Add(-time.Hour)}, {ID: "OLDEST", CreatedAt: now.Add(-2 * time.Hour)}}}
	_, err := newProvider(t, iam).Rotate(t.Context(), nil, nil)
	require.NoError(t, err)
	require.Equal(t, []string{"OLDEST"}, iam.deleted)
	require.Len(t, iam.keys, 2)
}

func TestRevoke_DeletesEveryGeneratedKey(t *testing.T) {
	iam := &fakeIAM{}
	err := newProvider(t, iam).Revoke(t.Context(), []json.RawMessage{
		json.RawMessage(`{"accessKeyId":"A1","secretAccessKey":"s"}`), json.RawMessage(`{"accessKeyId":"A2","secretAccessKey":"s"}`),
	})
	require.NoError(t, err)
	require.Equal(t, []string{"A1", "A2"}, iam.deleted)
}

func TestCheck_TrimsTheKey(t *testing.T) {
	iam := &fakeIAM{}
	require.NoError(t, newProvider(t, iam).Check(t.Context(), json.RawMessage(`{"accessKeyId":" A1 ","secretAccessKey":" s "}`)))
	require.Equal(t, []Credential{{AccessKeyID: "A1", SecretAccessKey: "s"}}, iam.checked)
}
