// Package ldapsearch holds the LDAP search helpers PAM discovery and Kerberos share.
// Spec: backend/src/lib/ldap/ldap-search-fns.ts.
package ldapsearch

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/go-ldap/ldap/v3"

	"github.com/infisical/api/internal/platform/windowssid"
)

// Attribute returns the first value of the named attribute, matched case-insensitively, or "".
func Attribute(entry *ldap.Entry, name string) string {
	for _, attr := range entry.Attributes {
		if strings.EqualFold(attr.Name, name) && len(attr.Values) > 0 {
			return attr.Values[0]
		}
	}
	return ""
}

// AttributeBytes returns the raw values of a binary attribute such as objectSid.
func AttributeBytes(entry *ldap.Entry, name string) [][]byte {
	for _, attr := range entry.Attributes {
		if strings.EqualFold(attr.Name, name) {
			return attr.ByteValues
		}
	}
	return nil
}

func DomainBaseDN(domainFQDN string) string {
	var parts []string
	for _, label := range strings.Split(domainFQDN, ".") {
		if label != "" {
			parts = append(parts, "DC="+label)
		}
	}
	return strings.Join(parts, ",")
}

var filterEscaper = strings.NewReplacer(`\`, `\5c`, `*`, `\2a`, `(`, `\28`, `)`, `\29`, "\x00", `\00`)

// EscapeFilterValue escapes the characters RFC 4515 makes special in a filter value.
func EscapeFilterValue(value string) string { return filterEscaper.Replace(value) }

func NetBIOSFromDomainFQDN(domainFQDN string) string {
	first, _, _ := strings.Cut(domainFQDN, ".")
	return strings.ToUpper(first)
}

// SIDEqualityFilter matches objectSid on the binary SID, since AD does not match its string form.
func SIDEqualityFilter(sid string) string {
	var b strings.Builder
	b.WriteString("(objectSid=")
	for _, c := range windowssid.ToBytes(sid) {
		fmt.Fprintf(&b, `\%02x`, c)
	}
	b.WriteString(")")
	return b.String()
}

type Scope int

const (
	ScopeSub Scope = iota
	ScopeBase
	ScopeOne
)

type Options struct {
	BaseDN           string
	Filter           string
	Attributes       []string
	TimeLimitSeconds int
	Scope            Scope
	SizeLimit        int
	// PageSize adds the paged-results control when set.
	PageSize                uint32
	AcceptSizeLimitExceeded bool
}

// Searcher is the part of an LDAP connection a search needs.
type Searcher interface {
	Search(req *ldap.SearchRequest) (*ldap.SearchResult, error)
	SearchWithPaging(req *ldap.SearchRequest, pagingSize uint32) (*ldap.SearchResult, error)
}

func (o *Options) request() *ldap.SearchRequest {
	scope := ldap.ScopeWholeSubtree
	switch o.Scope {
	case ScopeBase:
		scope = ldap.ScopeBaseObject
	case ScopeOne:
		scope = ldap.ScopeSingleLevel
	case ScopeSub:
	}
	return ldap.NewSearchRequest(o.BaseDN, scope, ldap.NeverDerefAliases, o.SizeLimit, o.TimeLimitSeconds, false, o.Filter, o.Attributes, nil)
}

// Search runs a search, returning the entries read so far when the server stops at the size limit and the caller
// accepts that.
func Search(client Searcher, opts *Options) ([]*ldap.Entry, error) {
	req := opts.request()
	var result *ldap.SearchResult
	var err error
	if opts.PageSize > 0 {
		result, err = client.SearchWithPaging(req, opts.PageSize)
	} else {
		result, err = client.Search(req)
	}
	if err != nil {
		if opts.AcceptSizeLimitExceeded && ldap.IsErrorWithCode(err, ldap.LDAPResultSizeLimitExceeded) && result != nil {
			return result.Entries, nil
		}
		return nil, err
	}
	return result.Entries, nil
}

// IsTimeout reports a server-side time limit or a client-side timeout.
func IsTimeout(err error) bool {
	return ldap.IsErrorWithCode(err, ldap.LDAPResultTimeLimitExceeded) ||
		errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) ||
		(err != nil && strings.Contains(err.Error(), "timed out"))
}
