package providers

import (
	"context"
	"crypto/tls"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/template"
)

const redisPasswordCharset = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.~!*"

// Redis issues ACL users by running the configured commands in a MULTI/EXEC transaction.
type Redis struct {
	Dial DialFunc
}

type redisInputs struct {
	host                  string
	port                  int
	username              string
	password              string
	creationStatement     string
	revocationStatement   string
	renewStatement        string
	ca                    string
	sslRejectUnauthorized bool
}

func parseRedisInputs(in Inputs) (*redisInputs, error) {
	for _, key := range []string{"host", "username", "creationStatement", "revocationStatement"} {
		if _, ok := in[key].(string); !ok {
			return nil, errutil.Invalid("Required", key)
		}
	}
	port, ok := num(in, "port")
	if !ok {
		return nil, errutil.Invalid("Required", "port")
	}
	return &redisInputs{
		host:                  strings.ToLower(strings.TrimSpace(str(in, "host"))),
		port:                  int(port),
		username:              strings.TrimSpace(str(in, "username")),
		password:              strings.TrimSpace(str(in, "password")),
		creationStatement:     strings.TrimSpace(str(in, "creationStatement")),
		revocationStatement:   strings.TrimSpace(str(in, "revocationStatement")),
		renewStatement:        strings.TrimSpace(str(in, "renewStatement")),
		ca:                    str(in, "ca"),
		sslRejectUnauthorized: boolean(in, "sslRejectUnauthorized", true),
	}, nil
}

func (Redis) ValidateInputs(_ context.Context, in Inputs, _ ValidateMeta) (Inputs, error) {
	p, err := parseRedisInputs(in)
	if err != nil {
		return nil, err
	}
	checks := []struct {
		name, source string
		allowed      []string
	}{
		{"Redis creation", p.creationStatement, []string{"username", "password", "expiration"}},
		{"Redis renew", p.renewStatement, []string{"username", "expiration"}},
		{"Redis revoke", p.revocationStatement, []string{"username"}},
	}
	for _, c := range checks {
		if err := template.Validate(c.name, c.source, template.ValidateOptions{AllowedExpressions: allow(c.allowed...)}); err != nil {
			return nil, errutil.BadRequest("%s", err.Error())
		}
	}
	out := Inputs{}
	for k, v := range in {
		out[k] = v
	}
	out["host"], out["username"], out["sslRejectUnauthorized"] = p.host, p.username, p.sslRejectUnauthorized
	out["creationStatement"], out["revocationStatement"] = p.creationStatement, p.revocationStatement
	return out, nil
}

// connect opens one authenticated connection. Like ioredis' auth(username), a configuration without a
// password sends the username as the AUTH password.
func (r Redis) connect(ctx context.Context, p *redisInputs) (*redis.Conn, func(), error) {
	var tlsConfig *tls.Config
	if p.ca != "" {
		pool, err := caPool(p.ca)
		if err != nil {
			return nil, nil, err
		}
		tlsConfig = &tls.Config{RootCAs: pool, ServerName: p.host, InsecureSkipVerify: !p.sslRejectUnauthorized, MinVersion: tls.VersionTLS12} //nolint:gosec // the dynamic secret turned verification off
	}
	client := redis.NewClient(&redis.Options{
		Addr:     net.JoinHostPort(p.host, strconv.Itoa(p.port)),
		Protocol: 2, MaxRetries: -1, DisableIdentity: true, ContextTimeoutEnabled: true,
		DialTimeout: 10 * time.Second, PoolSize: 1,
		Dialer: func(ctx context.Context, network, addr string) (net.Conn, error) {
			conn, err := r.Dial(ctx, network, addr)
			if err != nil || tlsConfig == nil {
				return conn, err
			}
			secured := tls.Client(conn, tlsConfig)
			if err := secured.HandshakeContext(ctx); err != nil {
				conn.Close() //nolint:errcheck // the handshake already failed
				return nil, err
			}
			return secured, nil
		},
	})
	conn := client.Conn()
	closeAll := func() {
		conn.Close()   //nolint:errcheck // quitting
		client.Close() //nolint:errcheck // quitting
	}
	args := []any{"AUTH", p.username}
	if p.password != "" {
		args = append(args, p.password)
	}
	reply, err := conn.Do(ctx, args...).Text()
	if err != nil {
		closeAll()
		return nil, nil, err
	}
	if reply != "OK" {
		closeAll()
		return nil, nil, errutil.BadRequest("Invalid credentials, Redis returned %s status", reply)
	}
	return conn, closeAll, nil
}

// runRedisTransaction splits statements on ";" and each command on spaces, and runs them in one MULTI.
func runRedisTransaction(ctx context.Context, conn *redis.Conn, statements string) error {
	cmds, err := conn.TxPipelined(ctx, func(pipe redis.Pipeliner) error {
		for _, statement := range strings.Split(statements, ";") {
			if statement == "" {
				continue
			}
			var args []any
			for _, arg := range strings.Split(statement, " ") {
				if arg = strings.TrimSpace(arg); arg != "" {
					args = append(args, arg)
				}
			}
			if len(args) > 0 {
				pipe.Do(ctx, args...)
			}
		}
		return nil
	})
	if err != nil {
		for _, cmd := range cmds {
			if cmd.Err() != nil {
				return errutil.BadRequest("Redis transaction failed with errors")
			}
		}
		return err
	}
	return nil
}

func (r Redis) ValidateConnection(ctx context.Context, in Inputs, _ string) error {
	p, err := parseRedisInputs(in)
	if err != nil {
		return err
	}
	tokens := []string{p.password, p.username, p.host, strconv.Itoa(p.port)}
	conn, closeAll, err := r.connect(ctx, p)
	if err != nil {
		return connectFailed(errorMessage(err), tokens...)
	}
	defer closeAll()
	if err := conn.Ping(ctx).Err(); err != nil {
		return connectFailed(err, tokens...)
	}
	return nil
}

func (r Redis) Create(ctx context.Context, req CreateRequest) (*Issued, error) {
	p, err := parseRedisInputs(req.Inputs)
	if err != nil {
		return nil, err
	}
	conn, closeAll, err := r.connect(ctx, p)
	if err != nil {
		return nil, err
	}
	defer closeAll()
	username, err := generateUsername(req, usernameOptions{})
	if err != nil {
		return nil, err
	}
	password := randomString(redisPasswordCharset, 64)
	statement, err := template.Render(p.creationStatement, map[string]any{
		"username": username, "password": password, "expiration": isoTime(req.ExpireAt),
	}, template.Options{NoEscape: true})
	if err == nil {
		err = runRedisTransaction(ctx, conn, statement)
	}
	if err != nil {
		return nil, createFailed(errorMessage(err), username, password, p.password, p.username)
	}
	return &Issued{EntityID: username, Data: map[string]any{"DB_USERNAME": username, "DB_PASSWORD": password}}, nil
}

func (r Redis) Revoke(ctx context.Context, req RevokeRequest) (string, error) {
	p, err := parseRedisInputs(req.Inputs)
	if err != nil {
		return "", err
	}
	conn, closeAll, err := r.connect(ctx, p)
	if err != nil {
		return "", err
	}
	defer closeAll()
	statement, err := template.Render(p.revocationStatement, map[string]any{"username": req.EntityID}, template.Options{NoEscape: true})
	if err == nil {
		err = runRedisTransaction(ctx, conn, statement)
	}
	if err != nil {
		return "", revokeFailed(errorMessage(err), req.EntityID, p.password, p.username)
	}
	return req.EntityID, nil
}

func (r Redis) Renew(ctx context.Context, in Inputs, entityID string, expireAt time.Time, _ string) (string, error) {
	p, err := parseRedisInputs(in)
	if err != nil {
		return "", err
	}
	if p.renewStatement == "" {
		return entityID, nil
	}
	conn, closeAll, err := r.connect(ctx, p)
	if err != nil {
		return "", err
	}
	defer closeAll()
	statement, err := template.Render(p.renewStatement, map[string]any{"username": entityID, "expiration": isoTime(expireAt)}, template.Options{NoEscape: true})
	if err == nil {
		err = runRedisTransaction(ctx, conn, statement)
	}
	if err != nil {
		return "", renewFailed(errorMessage(err), entityID, p.password, p.username)
	}
	return entityID, nil
}

func (Redis) PersistedLeaseFields() []string { return nil }
