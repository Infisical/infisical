// Package requestid gives every request an ID of the server's choosing and
// stores it in the request context. As in the TS backend, an ID the client
// sends is never adopted and the ID is returned only in error bodies (reqId),
// not in a response header.
package requestid

import (
	"context"
	"crypto/rand"
	"math/big"
	"net/http"
)

type ctxKey struct{}

// FromContext returns the request ID stored in ctx, or "" if none.
func FromContext(ctx context.Context) string {
	v, ok := ctx.Value(ctxKey{}).(string)
	if !ok {
		return ""
	}
	return v
}

// OriginPrefix returns the request ID prefix for this deployment. Infisical
// Cloud IDs carry a region segment (req-us-, req-eu-) so an ID's origin is
// identifiable at a glance; self-hosted and dedicated stay bare req-. Matches
// the Node.js backend convention.
func OriginPrefix(isInfisicalCloud bool, internalRegion string) string {
	if !isInfisicalCloud {
		return "req-"
	}
	if internalRegion == "eu" {
		return "req-eu-"
	}
	return "req-us-"
}

func Middleware(prefix string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := context.WithValue(r.Context(), ctxKey{}, generate(prefix))
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

// generate returns the prefix followed by 14 alphanumeric characters, the
// shape of alphaNumericNanoId(14) in the TS backend.
func generate(prefix string) string {
	id := make([]byte, 14)
	for i := range id {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(alphabet))))
		if err != nil {
			panic("requestid: crypto/rand failed: " + err.Error())
		}
		id[i] = alphabet[n.Int64()]
	}
	return prefix + string(id)
}
