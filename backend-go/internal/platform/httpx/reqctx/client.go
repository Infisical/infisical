package reqctx

import "context"

// Client is what the server knows about the caller before authentication.
type Client struct {
	// IP is the TS `req.realIp`.
	IP        string
	UserAgent string
}

type clientKey struct{}

func WithClient(ctx context.Context, client Client) context.Context {
	return context.WithValue(ctx, clientKey{}, client)
}

// ClientFrom returns the zero Client outside a request.
func ClientFrom(ctx context.Context) Client {
	if client, ok := ctx.Value(clientKey{}).(Client); ok {
		return client
	}
	return Client{}
}

// ClientIP is shorthand for ClientFrom(ctx).IP.
func ClientIP(ctx context.Context) string { return ClientFrom(ctx).IP }
