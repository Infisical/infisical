package ldapsearch

import (
	"errors"
	"strings"
	"testing"

	"github.com/go-ldap/ldap/v3"
	"github.com/stretchr/testify/require"
)

const computerSID = "S-1-5-21-1111111111-2222222222-3333333333-1105"

func TestAttribute(t *testing.T) {
	entry := ldap.NewEntry("CN=x", map[string][]string{"sAMAccountName": {"svc"}})
	require.Equal(t, "svc", Attribute(entry, "samaccountname"))
	require.Equal(t, "", Attribute(entry, "mail"))
	require.Equal(t, [][]byte{[]byte("svc")}, AttributeBytes(entry, "SAMACCOUNTNAME"))
}

func TestDomainBaseDN(t *testing.T) {
	require.Equal(t, "DC=corp,DC=example,DC=com", DomainBaseDN("corp.example.com"))
	require.Equal(t, "DC=corp", DomainBaseDN("corp."))
}

func TestEscapeFilterValue(t *testing.T) {
	require.Equal(t, `web\2a01`, EscapeFilterValue("web*01"))
	require.Equal(t, `a\28b\29c`, EscapeFilterValue("a(b)c"))
	require.Equal(t, `back\5cslash`, EscapeFilterValue(`back\slash`))
	require.Equal(t, `nul\00end`, EscapeFilterValue("nul\x00end"))
	require.Equal(t, `\2a\29\28objectClass=\2a`, EscapeFilterValue("*)(objectClass=*"))
	require.Equal(t, `\5c\2a`, EscapeFilterValue(`\*`))
	require.Equal(t, "server01.corp.example.com", EscapeFilterValue("server01.corp.example.com"))
}

func TestNetBIOSFromDomainFQDN(t *testing.T) {
	require.Equal(t, "CORP", NetBIOSFromDomainFQDN("corp.example.com"))
	require.Equal(t, "CORP", NetBIOSFromDomainFQDN("corp"))
}

func TestSIDEqualityFilter(t *testing.T) {
	filter := SIDEqualityFilter(computerSID)
	compiled, err := ldap.CompileFilter(filter)
	require.NoError(t, err)
	require.Contains(t, compiled.Children[1].Data.String(), "\x15\x00\x00\x00")
	require.False(t, strings.Contains(filter, computerSID))
}

type fakeSearcher struct {
	req      *ldap.SearchRequest
	pageSize uint32
	result   *ldap.SearchResult
	err      error
}

func (f *fakeSearcher) Search(req *ldap.SearchRequest) (*ldap.SearchResult, error) {
	f.req = req
	return f.result, f.err
}

func (f *fakeSearcher) SearchWithPaging(req *ldap.SearchRequest, size uint32) (*ldap.SearchResult, error) {
	f.req, f.pageSize = req, size
	return f.result, f.err
}

func TestSearchDefaults(t *testing.T) {
	f := &fakeSearcher{result: &ldap.SearchResult{Entries: []*ldap.Entry{ldap.NewEntry("CN=a", nil)}}}
	entries, err := Search(f, &Options{BaseDN: "DC=corp", Filter: "(objectClass=user)", Attributes: []string{"cn"}, TimeLimitSeconds: 30})
	require.NoError(t, err)
	require.Len(t, entries, 1)
	require.Equal(t, ldap.ScopeWholeSubtree, f.req.Scope)
	require.Equal(t, 30, f.req.TimeLimit)
	require.Zero(t, f.pageSize)

	_, err = Search(f, &Options{BaseDN: "DC=corp", Filter: "(cn=*)", PageSize: 500, Scope: ScopeOne})
	require.NoError(t, err)
	require.Equal(t, uint32(500), f.pageSize)
	require.Equal(t, ldap.ScopeSingleLevel, f.req.Scope)
}

func TestSearchSizeLimit(t *testing.T) {
	partial := &ldap.SearchResult{Entries: []*ldap.Entry{ldap.NewEntry("CN=a", nil)}}
	sizeErr := ldap.NewError(ldap.LDAPResultSizeLimitExceeded, errors.New("size limit"))

	_, err := Search(&fakeSearcher{result: partial, err: sizeErr}, &Options{Filter: "(cn=*)"})
	require.Error(t, err)

	entries, err := Search(&fakeSearcher{result: partial, err: sizeErr}, &Options{Filter: "(cn=*)", AcceptSizeLimitExceeded: true})
	require.NoError(t, err)
	require.Len(t, entries, 1)

	other := ldap.NewError(ldap.LDAPResultInsufficientAccessRights, errors.New("denied"))
	_, err = Search(&fakeSearcher{result: partial, err: other}, &Options{Filter: "(cn=*)", AcceptSizeLimitExceeded: true})
	require.Error(t, err)
}

func TestIsTimeout(t *testing.T) {
	require.True(t, IsTimeout(ldap.NewError(ldap.LDAPResultTimeLimitExceeded, errors.New("time"))))
	require.False(t, IsTimeout(ldap.NewError(ldap.LDAPResultBusy, errors.New("busy"))))
}
