package service

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
	"golang.org/x/crypto/ssh"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const credentialDialTimeout = 15 * time.Second

type protocolCredentials struct {
	host, username, password string
	port                     int
	out                      map[string]any
}

func (l *Lookups) validateProtocolCredentials(ctx context.Context, app models.App, method string, fields map[string]json.RawMessage) ([]byte, error) {
	if app == models.AppSSH {
		if method != "password" && method != "ssh-key" {
			return nil, invalidMethod("password", "ssh-key")
		}
	} else if method != "username-and-password" {
		return nil, invalidMethod("username-and-password")
	}
	creds, err := parseProtocolCredentials(fields, app, method)
	if err != nil {
		return nil, err
	}
	if l.deps.Dial == nil {
		return nil, errutil.NotImplemented("The app connection egress dialer is not available").WithShownMessage()
	}
	ctx, cancel := context.WithTimeout(ctx, credentialDialTimeout)
	defer cancel()
	if app == models.AppSSH {
		err = l.validateSSH(ctx, method, fields, creds)
	} else {
		var tlsConfig *tls.Config
		tlsConfig, err = creds.tlsConfig(fields)
		if err != nil {
			return nil, err
		}
		switch app {
		case models.AppPostgres:
			err = l.validatePostgres(ctx, creds, tlsConfig, fields)
		case models.AppRedis:
			err = l.validateRedis(ctx, creds, tlsConfig)
		default:
			err = l.validateSQL(ctx, app, creds, tlsConfig, fields)
		}
	}
	if err != nil {
		var validation *errutil.ValidationError
		if errors.As(err, &validation) {
			return nil, err
		}
		var refusal *errutil.Error
		if errors.As(err, &refusal) {
			return nil, err
		}
		message := err.Error()
		if blocked := egressMessage(err); blocked != "" {
			message = blocked
		}
		if creds.password != "" {
			message = strings.ReplaceAll(message, creds.password, "********************")
		}
		return nil, errutil.BadRequest("Unable to validate connection: %s", message)
	}
	return json.Marshal(creds.out)
}

func parseProtocolCredentials(fields map[string]json.RawMessage, app models.App, method string) (*protocolCredentials, error) {
	host, err := requiredCredential(fields, "host", "Host")
	if err != nil {
		return nil, err
	}
	username, err := requiredCredential(fields, "username", "Username")
	if err != nil {
		return nil, err
	}
	portInput := fields["port"]
	port, err := strconv.Atoi(string(portInput))
	if err != nil {
		var portText string
		if json.Unmarshal(portInput, &portText) == nil {
			port, err = strconv.Atoi(strings.TrimSpace(portText))
		}
	}
	if err != nil || port < 1 || port > 65535 {
		return nil, errutil.Invalid("Port must be an integer between 1 and 65535", "credentials", "port")
	}
	if app == models.AppRedis {
		host = strings.ToLower(host)
		_ = json.Unmarshal(fields["username"], &username)
	}
	c := &protocolCredentials{host: host, port: port, username: username, out: map[string]any{"host": host, "port": port, "username": username}}
	if (app == models.AppSSH && method == "ssh-key") || (app == models.AppRedis && fields["password"] == nil) {
		return c, nil
	}
	password, err := requiredCredential(fields, "password", "Password")
	if err != nil {
		return nil, err
	}
	if app == models.AppRedis {
		_ = json.Unmarshal(fields["password"], &password)
	}
	c.password, c.out["password"] = password, password
	return c, nil
}

func (c *protocolCredentials) address() string {
	return net.JoinHostPort(c.host, strconv.Itoa(c.port))
}

func (c *protocolCredentials) tlsConfig(fields map[string]json.RawMessage) (*tls.Config, error) {
	var enabled, reject *bool
	if err := json.Unmarshal(fields["sslEnabled"], &enabled); err != nil || enabled == nil {
		return nil, errutil.Invalid("Expected boolean", "credentials", "sslEnabled")
	}
	if err := json.Unmarshal(fields["sslRejectUnauthorized"], &reject); err != nil || reject == nil {
		return nil, errutil.Invalid("Expected boolean", "credentials", "sslRejectUnauthorized")
	}
	c.out["sslEnabled"], c.out["sslRejectUnauthorized"] = *enabled, *reject
	var certificate string
	if raw := fields["sslCertificate"]; raw != nil {
		if err := json.Unmarshal(raw, &certificate); err != nil || string(raw) == "null" {
			return nil, errutil.Invalid("Expected string", "credentials", "sslCertificate")
		}
		if certificate = strings.TrimSpace(certificate); certificate != "" {
			c.out["sslCertificate"] = certificate
		}
	}
	if !*enabled {
		return nil, nil
	}
	cfg, err := customTLS(certificate, reject)
	if err != nil {
		return nil, err
	}
	if cfg == nil {
		cfg = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	cfg.ServerName = c.host
	return cfg, nil
}

func (l *Lookups) validatePostgres(ctx context.Context, c *protocolCredentials, tlsConfig *tls.Config, fields map[string]json.RawMessage) error {
	database, err := requiredCredential(fields, "database", "Database")
	if err != nil {
		return err
	}
	c.out["database"] = database
	cfg, err := l.postgresConfig(c, tlsConfig, database)
	if err != nil {
		return err
	}
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return err
	}
	defer conn.Close(ctx) //nolint:errcheck // nothing to do about a failed close of a probe connection
	_, err = conn.Exec(ctx, "Select 1")
	return err
}

func (l *Lookups) postgresConfig(c *protocolCredentials, tlsConfig *tls.Config, database string) (*pgx.ConnConfig, error) {
	cfg, err := pgx.ParseConfig("host=localhost sslmode=disable")
	if err != nil {
		return nil, errors.New("unable to configure PostgreSQL driver")
	}
	cfg.Host, cfg.Port, cfg.Database, cfg.User, cfg.Password = c.host, uint16(c.port), database, c.username, c.password
	cfg.TLSConfig, cfg.Fallbacks, cfg.RuntimeParams = tlsConfig, nil, nil
	cfg.DialFunc = l.deps.Dial
	// The egress dialer resolves the host and checks the address it connects to.
	cfg.LookupFunc = func(_ context.Context, host string) ([]string, error) { return []string{host}, nil }
	return cfg, nil
}

func (l *Lookups) validateRedis(ctx context.Context, c *protocolCredentials, tlsConfig *tls.Config) error {
	client := l.redisClient(c, tlsConfig)
	defer closeQuietly(client)
	args := []any{"AUTH", c.username}
	if c.password != "" {
		args = append(args, c.password)
	}
	reply, err := client.Do(ctx, args...).Text()
	if err != nil {
		return err
	}
	if reply != "OK" {
		return errutil.BadRequest("Invalid credentials, Redis returned %s status", reply)
	}
	return nil
}

func (l *Lookups) validateSSH(ctx context.Context, method string, fields map[string]json.RawMessage, c *protocolCredentials) error {
	credential, err := sshAuthMethod(method, fields, c)
	if err != nil {
		return err
	}
	conn, err := l.deps.Dial(ctx, "tcp", c.address())
	if err != nil {
		return err
	}
	defer closeQuietly(conn)
	stop := context.AfterFunc(ctx, func() { closeQuietly(conn) })
	defer stop()
	client, _, _, err := ssh.NewClientConn(conn, c.address(), &ssh.ClientConfig{
		User: c.username, Auth: []ssh.AuthMethod{credential},
		// App connection validation has no known-host entry; PAM execution supplies its own.
		HostKeyCallback: ssh.InsecureIgnoreHostKey(), //nolint:gosec // see the comment above
	})
	if err != nil {
		if strings.Contains(err.Error(), "unable to authenticate") {
			return errutil.BadRequest("Unable to validate connection: SSH Error: Account credentials invalid.")
		}
		return err
	}
	closeQuietly(client)
	return nil
}

// sshAuthMethod reads the password, or the private key and its passphrase, the connection signs in with.
func sshAuthMethod(method string, fields map[string]json.RawMessage, c *protocolCredentials) (ssh.AuthMethod, error) {
	if method == "password" {
		return ssh.Password(c.password), nil
	}
	key, err := requiredCredential(fields, "privateKey", "Private key")
	if err != nil {
		return nil, err
	}
	c.out["privateKey"] = key
	var signer ssh.Signer
	var passphrase string
	if raw := fields["passphrase"]; raw != nil {
		if err := json.Unmarshal(raw, &passphrase); err != nil || string(raw) == "null" {
			return nil, errutil.Invalid("Expected string", "credentials", "passphrase")
		}
		passphrase = strings.TrimSpace(passphrase)
		c.out["passphrase"] = passphrase
	}
	if passphrase == "" {
		signer, err = ssh.ParsePrivateKey([]byte(key))
	} else {
		signer, err = ssh.ParsePrivateKeyWithPassphrase([]byte(key), []byte(passphrase))
	}
	if err != nil {
		return nil, errors.New("SSH Error: Cannot parse privateKey")
	}
	return ssh.PublicKeys(signer), nil
}

func (l *Lookups) redisClient(c *protocolCredentials, tlsConfig *tls.Config) *redis.Client {
	return redis.NewClient(&redis.Options{
		Addr: c.address(), Username: c.username, Password: c.password,
		Protocol: 2, MaxRetries: -1, DisableIdentity: true, ContextTimeoutEnabled: true,
		Dialer: func(ctx context.Context, network, addr string) (net.Conn, error) {
			conn, err := l.deps.Dial(ctx, network, addr)
			if err != nil || tlsConfig == nil {
				return conn, err
			}
			secured := tls.Client(conn, tlsConfig)
			if err := secured.HandshakeContext(ctx); err != nil {
				closeQuietly(conn)
				return nil, err
			}
			return secured, nil
		},
	})
}
