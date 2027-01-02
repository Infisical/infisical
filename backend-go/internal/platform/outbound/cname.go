// Package outbound holds helpers for calls this server makes to other hosts.
package outbound

import (
	"context"
	"strings"
)

const maxCNAMEHops = 10

// CNAMEResolver looks up the CNAME record of one name, without following it. It returns "" when
// the name has none.
type CNAMEResolver interface {
	LookupCNAME(ctx context.Context, hostname string) (target string, err error)
}

// FollowCNAMEChain returns the last name in hostname's CNAME chain, following at most ten hops so a
// loop ends. A failed lookup (including "no CNAME here", which is how every chain ends) is passed
// to onResolveError with the name that was looked up: returning an error from it aborts with that
// error, returning nil stops at that name.
func FollowCNAMEChain(
	ctx context.Context,
	resolver CNAMEResolver,
	hostname string,
	onResolveError func(err error, hostname string) error,
) (string, error) {
	current := hostname
	for range maxCNAMEHops {
		target, err := resolver.LookupCNAME(ctx, current)
		if err != nil {
			if abort := onResolveError(err, current); abort != nil {
				return "", abort
			}
			return current, nil
		}
		if target == "" {
			return current, nil
		}
		current = strings.TrimSuffix(target, ".")
	}
	return current, nil
}
