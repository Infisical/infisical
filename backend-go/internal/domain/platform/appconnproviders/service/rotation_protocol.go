package service

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/go-ldap/ldap/v3"
	"github.com/redis/go-redis/v9"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"golang.org/x/crypto/ssh"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// RunRedis runs work on the Redis server a connection's credentials point at, signed in as login when
// it is set. Signed in as the connection's user, it first checks the server accepts the credentials.
func (l *Lookups) RunRedis(ctx context.Context, credentials []byte, login *SQLLogin, work func(ctx context.Context, client *redis.Client) error) error {
	if l.deps.Dial == nil {
		return errutil.NotImplemented("The app connection egress dialer is not available").WithShownMessage()
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(credentials, &fields); err != nil {
		return errutil.InternalServer("Failed to read app connection credentials").WithErr(err)
	}
	c, err := parseProtocolCredentials(fields, models.AppRedis, "username-and-password")
	if err != nil {
		return err
	}
	tlsConfig, err := c.tlsConfig(fields)
	if err != nil {
		return err
	}
	if login != nil {
		c.username, c.password = login.Username, login.Password
	}
	ctx, cancel := context.WithTimeout(ctx, credentialDialTimeout)
	defer cancel()
	if login == nil {
		if err := l.validateRedis(ctx, c, tlsConfig); err != nil {
			return err
		}
	}
	client := l.redisClient(c, tlsConfig)
	defer closeQuietly(client)
	return work(ctx, client)
}

type storedMongoCredentials struct {
	Host                  string  `json:"host"`
	Port                  float64 `json:"port"`
	Username              string  `json:"username"`
	Password              string  `json:"password"`
	Database              string  `json:"database"`
	TLSEnabled            bool    `json:"tlsEnabled"`
	TLSRejectUnauthorized bool    `json:"tlsRejectUnauthorized"`
	TLSCertificate        string  `json:"tlsCertificate"`
}

// RunMongo pings the MongoDB database a connection's credentials point at, signed in as login when it
// is set, then runs work on it.
func (l *Lookups) RunMongo(ctx context.Context, credentials []byte, login *SQLLogin, work func(ctx context.Context, db *mongo.Database) error) error {
	if l.deps.Dial == nil {
		return errutil.NotImplemented("The app connection egress dialer is not available").WithShownMessage()
	}
	var stored storedMongoCredentials
	if err := json.Unmarshal(credentials, &stored); err != nil {
		return errutil.InternalServer("Failed to read app connection credentials").WithErr(err)
	}
	server := mongoServer{
		host: stored.Host, port: stored.Port, username: stored.Username, password: stored.Password,
		database: stored.Database, tlsEnabled: stored.TLSEnabled, tlsRejectUnauthorized: stored.TLSRejectUnauthorized,
		tlsCertificate: stored.TLSCertificate,
	}
	if login != nil {
		server.username, server.password = login.Username, login.Password
	}
	opts, err := l.mongoClientOptions(server)
	if err != nil {
		return err
	}
	client, err := mongo.Connect(opts)
	if err != nil {
		return err
	}
	defer client.Disconnect(context.WithoutCancel(ctx)) //nolint:errcheck // nothing to do about a failed disconnect
	db := client.Database(server.database)
	if err := db.RunCommand(ctx, bson.D{{Key: "ping", Value: 1}}).Err(); err != nil {
		return err
	}
	return work(ctx, db)
}

// RunLDAP runs work on the LDAP server a connection's credentials point at, bound as login (its
// Username is a DN or user principal name) when it is set, else as the connection's principal.
func (l *Lookups) RunLDAP(ctx context.Context, credentials []byte, login *SQLLogin, work func(ctx context.Context, conn *ldap.Conn) error) error {
	if l.deps.Dial == nil {
		return errutil.NotImplemented("The app connection egress dialer is not available").WithShownMessage()
	}
	var c ldapCredentials
	if err := json.Unmarshal(credentials, &c); err != nil {
		return errutil.InternalServer("Failed to read app connection credentials").WithErr(err)
	}
	if login != nil {
		c.DN, c.Password = login.Username, login.Password
	}
	conn, err := l.bindLDAP(ctx, &c)
	if err != nil {
		return err
	}
	defer closeQuietly(conn)
	return work(ctx, conn)
}

// DialSSH signs in to the SSH server a connection's credentials point at, with a password as login
// when it is set, else with the connection's own method ("password" or "ssh-key"). The caller closes
// the client.
func (l *Lookups) DialSSH(ctx context.Context, credentials []byte, method string, login *SQLLogin) (*ssh.Client, error) {
	if l.deps.Dial == nil {
		return nil, errutil.NotImplemented("The app connection egress dialer is not available").WithShownMessage()
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(credentials, &fields); err != nil {
		return nil, errutil.InternalServer("Failed to read app connection credentials").WithErr(err)
	}
	if login != nil {
		method = "password"
		fields["username"], _ = json.Marshal(login.Username)
		fields["password"], _ = json.Marshal(login.Password)
	}
	c, err := parseProtocolCredentials(fields, models.AppSSH, method)
	if err != nil {
		return nil, err
	}
	auth, err := sshAuthMethod(method, fields, c)
	if err != nil {
		return nil, err
	}
	dialCtx, cancel := context.WithTimeout(ctx, credentialDialTimeout)
	defer cancel()
	conn, err := l.deps.Dial(dialCtx, "tcp", c.address())
	if err != nil {
		return nil, err
	}
	stop := context.AfterFunc(dialCtx, func() { closeQuietly(conn) })
	clientConn, channels, requests, err := ssh.NewClientConn(conn, c.address(), &ssh.ClientConfig{
		User: c.username, Auth: []ssh.AuthMethod{auth},
		// SSH app connections store no known-host entry, as in the TS backend.
		HostKeyCallback: ssh.InsecureIgnoreHostKey(), //nolint:gosec // see the comment above
	})
	if !stop() {
		if clientConn != nil {
			closeQuietly(clientConn)
		}
		return nil, errors.New("Timed out while waiting for handshake")
	}
	if err != nil {
		closeQuietly(conn)
		if strings.Contains(err.Error(), "unable to authenticate") {
			return nil, errors.New("All configured authentication methods failed")
		}
		return nil, err
	}
	return ssh.NewClient(clientConn, channels, requests), nil
}
