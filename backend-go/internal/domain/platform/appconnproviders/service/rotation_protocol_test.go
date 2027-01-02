package service

import (
	"context"
	"encoding/json"
	"net"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"
)

func TestRunRedis_SignsInAsTheConnectionOrTheLogin(t *testing.T) {
	server := miniredis.RunT(t)
	token := uuid.NewString()
	server.RequireAuth(token)
	lookups := &Lookups{deps: &LookupsDeps{Dial: (&net.Dialer{}).DialContext}}
	credentials, err := json.Marshal(map[string]any{
		"host": server.Host(), "port": server.Port(), "username": "default", "password": token,
		"sslEnabled": false, "sslRejectUnauthorized": true,
	})
	require.NoError(t, err)

	err = lookups.RunRedis(t.Context(), credentials, nil, func(ctx context.Context, client *redis.Client) error {
		return client.Set(ctx, "k", "v", 0).Err()
	})
	require.NoError(t, err)
	value, _ := server.Get("k")
	require.Equal(t, "v", value)

	err = lookups.RunRedis(t.Context(), credentials, &SQLLogin{Username: "default", Password: uuid.NewString()}, func(ctx context.Context, client *redis.Client) error {
		return client.Ping(ctx).Err()
	})
	require.Error(t, err)
}
