package ldappassword

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/go-ldap/ldap/v3"
	"github.com/stretchr/testify/require"
)

type modifyCall struct {
	login *Credential
	dn    string
	req   *ldap.ModifyRequest
}

type fakeDirectory struct {
	modifies  []modifyCall
	verified  []Credential
	saved     []string
	modifyErr error
	verifyErr error
}

func (f *fakeDirectory) Modify(_ context.Context, login *Credential, dn string, modify func(string) *ldap.ModifyRequest) error {
	if f.modifyErr != nil {
		return f.modifyErr
	}
	f.modifies = append(f.modifies, modifyCall{login: login, dn: dn, req: modify("CN=resolved")})
	return nil
}

func (f *fakeDirectory) Verify(_ context.Context, c Credential) error {
	f.verified = append(f.verified, c)
	return f.verifyErr
}

func (f *fakeDirectory) SaveConnectionPassword(_ context.Context, p string) error {
	f.saved = append(f.saved, p)
	return nil
}

var connection = Connection{Provider: "active-directory", URL: "ldaps://dc.example.com", DN: "CN=admin,DC=example,DC=com", Password: strings.Repeat("a", 10)}

func newProvider(t *testing.T, d Directory, c Connection, params string, activeIndex int) *Provider {
	t.Helper()
	p, err := New(d, c, json.RawMessage(params), activeIndex)
	require.NoError(t, err)
	return p
}

func decode(t *testing.T, raw json.RawMessage) Credential {
	t.Helper()
	var c Credential
	require.NoError(t, json.Unmarshal(raw, &c))
	return c
}

func TestIssue_TargetByConnectionPrincipalResetsPassword(t *testing.T) {
	d := &fakeDirectory{}
	p := newProvider(t, d, connection, `{"dn":"CN=svc,DC=example,DC=com"}`, 0)
	raw, err := p.Issue(t.Context(), nil)
	require.NoError(t, err)
	issued := decode(t, raw)
	require.Equal(t, "CN=svc,DC=example,DC=com", issued.DN)
	require.Len(t, issued.Password, 48)
	require.Len(t, d.modifies, 1)
	require.Nil(t, d.modifies[0].login)
	require.Len(t, d.modifies[0].req.Changes, 1)
	require.Equal(t, uint(ldap.ReplaceAttribute), d.modifies[0].req.Changes[0].Operation)
	require.Equal(t, encodePassword(issued.Password), d.modifies[0].req.Changes[0].Modification.Vals[0])
	require.Equal(t, []Credential{issued}, d.verified)
	require.Empty(t, d.saved)
}

func TestIssue_ConnectionPrincipalChangesAndSavesPassword(t *testing.T) {
	d := &fakeDirectory{}
	p := newProvider(t, d, connection, `{"dn":"CN=admin,DC=example,DC=com"}`, 0)
	raw, err := p.Issue(t.Context(), nil)
	require.NoError(t, err)
	issued := decode(t, raw)
	changes := d.modifies[0].req.Changes
	require.Len(t, changes, 2)
	require.Equal(t, uint(ldap.DeleteAttribute), changes[0].Operation)
	require.Equal(t, encodePassword(connection.Password), changes[0].Modification.Vals[0])
	require.Equal(t, uint(ldap.AddAttribute), changes[1].Operation)
	require.Equal(t, []string{issued.Password}, d.saved)
}

func TestTargetPrincipal_SignsInWithItsCurrentPassword(t *testing.T) {
	d := &fakeDirectory{}
	params := `{"dn":"svc@example.com","rotationMethod":"target-principal"}`
	current := strings.Repeat("c", 12)
	temporary, _ := json.Marshal(map[string]string{"password": current})
	_, err := newProvider(t, d, connection, params, 0).Issue(t.Context(), temporary)
	require.NoError(t, err)
	require.Equal(t, &Credential{DN: "svc@example.com", Password: current}, d.modifies[0].login)
	require.Equal(t, encodePassword(current), d.modifies[0].req.Changes[0].Modification.Vals[0])

	active, _ := json.Marshal(Credential{DN: "svc@example.com", Password: strings.Repeat("d", 12)})
	_, err = newProvider(t, d, connection, params, 1).Rotate(t.Context(), active, nil)
	require.NoError(t, err)
	require.Equal(t, strings.Repeat("d", 12), d.modifies[1].login.Password)

	old, _ := json.Marshal(Credential{DN: "svc@example.com", Password: strings.Repeat("e", 12)})
	require.NoError(t, newProvider(t, d, connection, params, 1).Revoke(t.Context(), []json.RawMessage{active, old}))
	require.Equal(t, strings.Repeat("e", 12), d.modifies[2].login.Password)
}

func TestRotate_RequiresLDAPS(t *testing.T) {
	d := &fakeDirectory{}
	plain := connection
	plain.URL = "ldap://dc.example.com"
	_, err := newProvider(t, d, plain, `{"dn":"CN=svc,DC=example,DC=com"}`, 0).Rotate(t.Context(), nil, nil)
	require.EqualError(t, err, "Password Rotation requires an LDAPS connection")
	require.Empty(t, d.modifies)
}

func TestRotate_ErrorsAreRedacted(t *testing.T) {
	current := strings.Repeat("f", 12)
	d := &fakeDirectory{modifyErr: errors.New("rejected " + current)}
	params := `{"dn":"CN=svc,DC=example,DC=com","rotationMethod":"target-principal"}`
	active, _ := json.Marshal(Credential{DN: "CN=svc,DC=example,DC=com", Password: current})
	_, err := newProvider(t, d, connection, params, 0).Rotate(t.Context(), active, nil)
	require.ErrorContains(t, err, "Provider Modify Error \u2014 rejected")
	require.NotContains(t, err.Error(), current)

	d = &fakeDirectory{verifyErr: errors.New("Bind Error: invalid")}
	_, err = newProvider(t, d, connection, `{"dn":"CN=svc,DC=example,DC=com"}`, 0).Rotate(t.Context(), nil, nil)
	require.EqualError(t, err, "Failed to verify credentials - Bind Error: invalid")
}

func TestCheck_VerifiesActiveCredentials(t *testing.T) {
	d := &fakeDirectory{}
	active := Credential{DN: "CN=svc,DC=example,DC=com", Password: strings.Repeat("g", 12)}
	raw, _ := json.Marshal(active)
	require.NoError(t, newProvider(t, d, connection, `{"dn":"CN=svc,DC=example,DC=com"}`, 0).Check(t.Context(), raw))
	require.Equal(t, []Credential{active}, d.verified)
}

func TestEncodePassword_IsQuotedUTF16LE(t *testing.T) {
	require.Equal(t, "\"\x00a\x00\"\x00", encodePassword("a"))
}
