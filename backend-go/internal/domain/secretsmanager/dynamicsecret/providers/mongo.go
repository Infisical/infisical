package providers

import (
	"context"
	"crypto/tls"
	"net"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/infisical/api/internal/platform/errutil"
)

// MongoDB issues database users with createUser on the configured database. Leases cannot be renewed.
type MongoDB struct {
	Dial DialFunc
}

type mongoInputs struct {
	host                  string
	port                  int
	username              string
	password              string
	database              string
	ca                    string
	sslRejectUnauthorized bool
	roles                 []string
}

func parseMongoInputs(in Inputs) (*mongoInputs, error) {
	p := &mongoInputs{
		host:                  strings.ToLower(strings.TrimSpace(str(in, "host"))),
		username:              strings.TrimSpace(str(in, "username")),
		password:              strings.TrimSpace(str(in, "password")),
		database:              strings.TrimSpace(str(in, "database")),
		ca:                    strings.TrimSpace(str(in, "ca")),
		sslRejectUnauthorized: boolean(in, "sslRejectUnauthorized", true),
		roles:                 strList(in, "roles"),
	}
	for key, value := range map[string]string{"host": p.host, "username": p.username, "password": p.password, "database": p.database} {
		if value == "" {
			return nil, errutil.Invalid("String must contain at least 1 character(s)", key)
		}
	}
	if len(p.roles) == 0 {
		return nil, errutil.Invalid("Array must contain at least 1 element(s)", "roles")
	}
	if port, ok := num(in, "port"); ok {
		p.port = int(port)
	}
	return p, nil
}

func (MongoDB) ValidateInputs(_ context.Context, in Inputs, _ ValidateMeta) (Inputs, error) {
	p, err := parseMongoInputs(in)
	if err != nil {
		return nil, err
	}
	out := Inputs{}
	for k, v := range in {
		out[k] = v
	}
	out["host"], out["username"], out["password"], out["database"] = p.host, p.username, p.password, p.database
	out["sslRejectUnauthorized"] = p.sslRejectUnauthorized
	return out, nil
}

// client connects with mongodb+srv:// when no port is set, otherwise directly to host:port.
func (m MongoDB) client(p *mongoInputs) (*mongo.Client, error) {
	isSrv := p.port == 0
	uri := "mongodb+srv://" + p.host
	if !isSrv {
		uri = "mongodb://" + net.JoinHostPort(p.host, strconv.Itoa(p.port))
	}
	opts := options.Client().ApplyURI(uri).
		SetAuth(options.Credential{Username: p.username, Password: p.password}).
		SetDirect(!isSrv).
		SetDialer(m.Dial).
		SetConnectTimeout(10 * time.Second).
		SetServerSelectionTimeout(10 * time.Second)
	if isSrv || p.ca != "" {
		tlsConfig := &tls.Config{ServerName: p.host, InsecureSkipVerify: !p.sslRejectUnauthorized, MinVersion: tls.VersionTLS12} //nolint:gosec // the dynamic secret turned verification off
		if p.ca != "" {
			pool, err := caPool(p.ca)
			if err != nil {
				return nil, err
			}
			tlsConfig.RootCAs = pool
		}
		opts.SetTLSConfig(tlsConfig)
	}
	return mongo.Connect(opts)
}

func (m MongoDB) ValidateConnection(ctx context.Context, in Inputs, _ string) error {
	p, err := parseMongoInputs(in)
	if err != nil {
		return err
	}
	tokens := []string{p.password, p.username, p.database, p.host}
	client, err := m.client(p)
	if err != nil {
		return connectFailed(err, tokens...)
	}
	defer client.Disconnect(ctx) //nolint:errcheck // closing
	if err := client.Database(p.database).RunCommand(ctx, bson.D{{Key: "ping", Value: 1}}).Err(); err != nil {
		return connectFailed(err, tokens...)
	}
	return nil
}

func (m MongoDB) Create(ctx context.Context, req CreateRequest) (*Issued, error) {
	p, err := parseMongoInputs(req.Inputs)
	if err != nil {
		return nil, err
	}
	username, err := generateUsername(req, usernameOptions{})
	if err != nil {
		return nil, createFailed(errorMessage(err), p.password, p.username, p.database)
	}
	password := randomString(redisPasswordCharset, 48)
	client, err := m.client(p)
	if err == nil {
		defer client.Disconnect(ctx) //nolint:errcheck // closing
		err = client.Database(p.database).RunCommand(ctx, bson.D{
			{Key: "createUser", Value: username}, {Key: "pwd", Value: password}, {Key: "roles", Value: p.roles},
		}).Err()
	}
	if err != nil {
		return nil, createFailed(err, username, password, p.password, p.username, p.database)
	}
	return &Issued{EntityID: username, Data: map[string]any{"DB_USERNAME": username, "DB_PASSWORD": password}}, nil
}

func (m MongoDB) Revoke(ctx context.Context, req RevokeRequest) (string, error) {
	p, err := parseMongoInputs(req.Inputs)
	if err != nil {
		return "", err
	}
	client, err := m.client(p)
	if err == nil {
		defer client.Disconnect(ctx) //nolint:errcheck // closing
		err = client.Database(p.database).RunCommand(ctx, bson.D{{Key: "dropUser", Value: req.EntityID}}).Err()
	}
	if err != nil {
		return "", revokeFailed(err, req.EntityID, p.password, p.username, p.database)
	}
	return req.EntityID, nil
}

func (MongoDB) Renew(_ context.Context, _ Inputs, entityID string, _ time.Time, _ string) (string, error) {
	return entityID, nil
}

func (MongoDB) PersistedLeaseFields() []string { return nil }
