package gcpserviceaccountkey

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type fakeIAM struct {
	keys       map[string]bool
	next       int
	createErr  error
	emptyKey   bool
	deleteErrs map[string]error
	deleted    []string
	authErr    error
}

func (f *fakeIAM) CreateKey(_ context.Context, email string) (CreatedKey, error) {
	if f.createErr != nil {
		return CreatedKey{}, f.createErr
	}
	f.next++
	id := "key" + string(rune('0'+f.next))
	f.keys[id] = true
	data := base64.StdEncoding.EncodeToString([]byte(`{"private_key_id":"` + id + `"}`))
	if f.emptyKey {
		data = ""
	}
	return CreatedKey{Name: "projects/p/serviceAccounts/" + email + "/keys/" + id, PrivateKeyData: data}, nil
}

func (f *fakeIAM) DeleteKey(_ context.Context, _, keyID string) error {
	f.deleted = append(f.deleted, keyID)
	if err := f.deleteErrs[keyID]; err != nil {
		return err
	}
	if !f.keys[keyID] {
		return &APIError{Status: 404, Message: "not found"}
	}
	delete(f.keys, keyID)
	return nil
}

func (f *fakeIAM) Authenticate(context.Context, []byte) error { return f.authErr }

func newProvider(t *testing.T, f *fakeIAM, activeIndex int) *Provider {
	t.Helper()
	p, err := New(f, json.RawMessage(`{"serviceAccountEmail":"sa@p.iam.gserviceaccount.com"}`), activeIndex)
	require.NoError(t, err)
	return p
}

func TestIssueDecodesKey(t *testing.T) {
	f := &fakeIAM{keys: map[string]bool{}}
	raw, err := newProvider(t, f, 0).Issue(context.Background(), nil)
	require.NoError(t, err)
	var c Credential
	require.NoError(t, json.Unmarshal(raw, &c))
	assert.Equal(t, Credential{KeyID: "key1", ServiceAccountKey: `{"private_key_id":"key1"}`}, c)
}

func TestIssueDeletesKeyWithoutPrivateData(t *testing.T) {
	f := &fakeIAM{keys: map[string]bool{}, emptyKey: true}
	_, err := newProvider(t, f, 0).Issue(context.Background(), nil)
	require.EqualError(t, err, `GCP did not return the private key for the new key "key1" of service account "sa@p.iam.gserviceaccount.com".`)
	assert.Empty(t, f.keys)
}

func TestCreateErrors(t *testing.T) {
	cases := map[string]struct {
		err  error
		want string
	}{
		"disabled":     {&APIError{Status: 403, Reason: "SERVICE_DISABLED"}, `Failed to create a key for GCP service account "sa@p.iam.gserviceaccount.com": the Identity and Access Management (IAM) API is not enabled on the GCP project of the connection's service account. Enable it in the Google Cloud console and try again.`},
		"forbidden":    {&APIError{Status: 403}, `Failed to create a key for GCP service account "sa@p.iam.gserviceaccount.com": the connection's service account is not allowed to manage keys of GCP service account "sa@p.iam.gserviceaccount.com". Grant it the Service Account Key Admin role (roles/iam.serviceAccountKeyAdmin) on that service account and try again.`},
		"not found":    {&APIError{Status: 404}, `Failed to create a key for GCP service account "sa@p.iam.gserviceaccount.com": GCP service account "sa@p.iam.gserviceaccount.com" was not found.`},
		"precondition": {&APIError{Status: 400, GoogleStatus: "FAILED_PRECONDITION", Message: "Precondition check failed."}, `Failed to create a key for GCP service account "sa@p.iam.gserviceaccount.com": Precondition check failed. This usually means GCP service account "sa@p.iam.gserviceaccount.com" already has the maximum of 10 keys, or an organization policy (iam.disableServiceAccountKeyCreation) blocks key creation.`},
		"other":        {&APIError{Status: 500, Message: "boom"}, `Failed to create a key for GCP service account "sa@p.iam.gserviceaccount.com": boom`},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := newProvider(t, &fakeIAM{keys: map[string]bool{}, createErr: tc.err}, 0).Issue(context.Background(), nil)
			require.EqualError(t, err, tc.want)
		})
	}
}

func TestRotateDeletesInactiveKey(t *testing.T) {
	f := &fakeIAM{keys: map[string]bool{"old": true}}
	raw, err := newProvider(t, f, 0).Rotate(context.Background(), nil, json.RawMessage(`{"keyId":"old"}`))
	require.NoError(t, err)
	assert.Contains(t, string(raw), `"keyId":"key1"`)
	assert.Equal(t, map[string]bool{"key1": true}, f.keys)
}

func TestRotateCleansUpWhenDeleteFails(t *testing.T) {
	f := &fakeIAM{keys: map[string]bool{"old": true}, deleteErrs: map[string]error{"old": &APIError{Status: 500, Message: "boom"}}}
	_, err := newProvider(t, f, 0).Rotate(context.Background(), nil, json.RawMessage(`{"keyId":"old"}`))
	require.EqualError(t, err, `Failed to delete key "old" of GCP service account "sa@p.iam.gserviceaccount.com": boom`)
	assert.Equal(t, map[string]bool{"old": true}, f.keys, "the new key is deleted and the old one kept")

	f = &fakeIAM{keys: map[string]bool{"old": true}, deleteErrs: map[string]error{"old": &APIError{Status: 500, Message: "boom"}, "key1": &APIError{Status: 500, Message: "again"}}}
	_, err = newProvider(t, f, 0).Rotate(context.Background(), nil, json.RawMessage(`{"keyId":"old"}`))
	require.EqualError(t, err, `Failed to delete key "old" of GCP service account "sa@p.iam.gserviceaccount.com": boom The new key "key1" could not be deleted and may need to be removed manually from GCP service account "sa@p.iam.gserviceaccount.com": Failed to delete key "key1" of GCP service account "sa@p.iam.gserviceaccount.com": again`)
}

func TestRevokeDeletesActiveKeyLastAndIgnoresMissing(t *testing.T) {
	f := &fakeIAM{keys: map[string]bool{"a": true}}
	err := newProvider(t, f, 0).Revoke(context.Background(), []json.RawMessage{json.RawMessage(`{"keyId":"a"}`), json.RawMessage(`{"keyId":"gone"}`)})
	require.NoError(t, err)
	assert.Equal(t, []string{"gone", "a"}, f.deleted)
	assert.Empty(t, f.keys)
}

func TestCheck(t *testing.T) {
	p := newProvider(t, &fakeIAM{keys: map[string]bool{}}, 0)
	require.NoError(t, p.Check(context.Background(), json.RawMessage(`{"keyId":"k","serviceAccountKey":"{}"}`)))

	err := p.Check(context.Background(), json.RawMessage(`{"keyId":"k","serviceAccountKey":"not json"}`))
	require.EqualError(t, err, `GCP rejected key "k" of service account "sa@p.iam.gserviceaccount.com": The service account key is not valid JSON.`)

	p = newProvider(t, &fakeIAM{keys: map[string]bool{}, authErr: errors.New("invalid_grant: Invalid JWT Signature.")}, 0)
	err = p.Check(context.Background(), json.RawMessage(`{"keyId":"k","serviceAccountKey":"{}"}`))
	require.EqualError(t, err, `GCP rejected key "k" of service account "sa@p.iam.gserviceaccount.com": invalid_grant: Invalid JWT Signature.`)
}
