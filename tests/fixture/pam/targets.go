package pam

import (
	"fmt"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra"
	"github.com/Infisical/infisical/tests/infra/target"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

// Kind is a type of server a PAM account logs in to, run as a real container.
type Kind struct {
	// AccountType is the account type and the segment of its create route.
	AccountType string
	Spec        target.Spec

	// AdminUser and AdminPassword can create users and rotate any password.
	AdminUser     string
	AdminPassword string

	// Rotates is whether Infisical can rotate this type's password.
	Rotates bool
	// VerifiesOnCreate is whether creating an account logs in, rather than only opening a socket.
	VerifiesOnCreate bool
	// Refusal is part of the reason the server gives for a wrong password.
	Refusal string

	connection  func(host string, port int) map[string]any
	credentials func(user, password string) map[string]any
	createUser  func(user, password string) []string
	setPassword func(user, password string) []string
	login       func(user, password string) []string
}

// Target is a running server of one Kind.
type Target struct {
	Kind
	Host string
	Port int
	h    *target.Handle
}

// Open returns the package's container of this kind, declared in TestMain with harness.WithInfra(target.Module(kind.Spec)).
func (k Kind) Open(tt *testing.T, tn *harness.Tenant) *Target {
	tt.Helper()
	h := tn.Module(tt, target.KeyFor(k.Spec.Name), fmt.Sprintf("harness.WithInfra(target.Module(pam.%s.Spec))", k.Spec.Name)).(*target.Handle)
	in := h.Endpoint(infra.Internal)
	return &Target{Kind: k, Host: in.Host, Port: in.Port, h: h}
}

// AccountBody is the create body for an account on this target.
func (t *Target) AccountBody(folder Folder, tmpl Template, name, user, password string) map[string]any {
	return map[string]any{
		"name":              name,
		"folderId":          folder.ID,
		"templateId":        tmpl.ID,
		"connectionDetails": t.connection(t.Host, t.Port),
		"credentials":       t.credentials(user, password),
	}
}

// Credentials is the credentials object for an update body.
func (t *Target) Credentials(user, password string) map[string]any {
	return t.credentials(user, password)
}

// NewUser creates a user that can log in, named uniquely so tests never share one.
func (t *Target) NewUser(tt *testing.T) (user, password string) {
	tt.Helper()
	user = "u" + strings.ToLower(id.Short()+id.Short())
	password = "Pw" + strings.ReplaceAll(id.Short()+id.Short(), "-", "") + "9!x"
	t.exec(tt, t.createUser(user, password))
	return user, password
}

// SetPassword changes a user's password behind Infisical's back.
func (t *Target) SetPassword(tt *testing.T, user, password string) {
	tt.Helper()
	t.exec(tt, t.setPassword(user, password))
}

// Login reports why a user could not log in, or nil when it could.
func (t *Target) Login(tt *testing.T, user, password string) error {
	tt.Helper()
	require.NotNilf(tt, t.login, "%s has no login check", t.AccountType)
	_, err := t.h.Exec(tt.Context(), t.login(user, password)...)
	return err
}

func (t *Target) exec(tt *testing.T, cmd []string) {
	tt.Helper()
	out, err := t.h.Exec(tt.Context(), cmd...)
	require.NoErrorf(tt, err, "on the %s target: %s", t.AccountType, out)
}

func sh(script string) []string { return []string{"sh", "-c", script} }

func hostPort(host string, port int) map[string]any {
	return map[string]any{"host": host, "port": port}
}

func sqlConnection(database string) func(string, int) map[string]any {
	return func(host string, port int) map[string]any {
		c := hostPort(host, port)
		c["database"] = database
		c["sslEnabled"] = false
		c["sslRejectUnauthorized"] = false
		return c
	}
}

func passwordCredentials(user, password string) map[string]any {
	return map[string]any{"username": user, "password": password}
}

const (
	mysqlRoot     = "rootpw"
	mysqlDatabase = "pam"
)

func mysqlCmd(user, password, sql string) []string {
	return []string{"mysql", "-h127.0.0.1", "-u" + user, "-p" + password, "-e", sql}
}

var MySQL = Kind{
	AccountType: "mysql",
	Spec: target.Spec{
		Name:  "MySQL",
		Image: "mysql:8.4.6",
		Env:   map[string]string{"MYSQL_ROOT_PASSWORD": mysqlRoot, "MYSQL_DATABASE": mysqlDatabase},
		Port:  3306,
		// The entrypoint's first server skips networking, so a TCP ping only answers the real one.
		Ready:          infra.ForExec([]string{"mysqladmin", "ping", "-h127.0.0.1", "-uroot", "-p" + mysqlRoot}),
		StartupTimeout: 3 * time.Minute,
	},
	AdminUser: "root", AdminPassword: mysqlRoot,
	Rotates: true, VerifiesOnCreate: true, Refusal: "Access denied for user",
	connection:  sqlConnection(mysqlDatabase),
	credentials: passwordCredentials,
	createUser: func(u, p string) []string {
		return mysqlCmd("root", mysqlRoot, fmt.Sprintf("CREATE USER '%s'@'%%' IDENTIFIED BY '%s'; GRANT ALL ON %s.* TO '%s'@'%%'", u, p, mysqlDatabase, u))
	},
	setPassword: func(u, p string) []string {
		return mysqlCmd("root", mysqlRoot, fmt.Sprintf("ALTER USER '%s'@'%%' IDENTIFIED BY '%s'", u, p))
	},
	login: func(u, p string) []string { return mysqlCmd(u, p, "SELECT 1") },
}

const (
	cockroachAdmin   = "pamadmin"
	cockroachAdminPw = "adminpw"
)

// The entrypoint's node certificate names only 127.0.0.1, and its COCKROACH_USER would otherwise be the default user.
func cockroachSQL(sql string) []string {
	return []string{"/cockroach/cockroach", "sql", "--certs-dir=/cockroach/certs", "--user=root", "--host=127.0.0.1", "-e", sql}
}

// CockroachDB runs secure: an insecure node accepts any password.
var CockroachDB = Kind{
	AccountType: "cockroachdb",
	Spec: target.Spec{
		Name:           "CockroachDB",
		Image:          "cockroachdb/cockroach:v24.3.5",
		Command:        []string{"start-single-node"},
		Env:            map[string]string{"COCKROACH_USER": cockroachAdmin, "COCKROACH_PASSWORD": cockroachAdminPw},
		Port:           26257,
		Ready:          infra.ForExec([]string{"test", "-f", "/cockroach/init_success"}),
		StartupTimeout: 3 * time.Minute,
	},
	AdminUser: cockroachAdmin, AdminPassword: cockroachAdminPw,
	Rotates: true, VerifiesOnCreate: true, Refusal: "password authentication failed",
	connection: func(host string, port int) map[string]any {
		c := sqlConnection("defaultdb")(host, port)
		c["sslEnabled"] = true
		return c
	},
	credentials: passwordCredentials,
	createUser: func(u, p string) []string {
		return cockroachSQL(fmt.Sprintf("CREATE USER %s WITH PASSWORD '%s'; GRANT ALL ON DATABASE defaultdb TO %s", u, p, u))
	},
	setPassword: func(u, p string) []string { return cockroachSQL(fmt.Sprintf("ALTER USER %s WITH PASSWORD '%s'", u, p)) },
	login: func(u, p string) []string {
		return []string{"/cockroach/cockroach", "sql", "--url", fmt.Sprintf("postgresql://%s:%s@localhost:26257/defaultdb?sslmode=require", u, p), "-e", "SELECT 1"}
	},
}

const mongoRoot = "rootpw"

func mongoEval(js string) []string {
	return []string{"mongosh", "--quiet", "-u", "root", "-p", mongoRoot, "--authenticationDatabase", "admin", "--eval", js}
}

var MongoDB = Kind{
	AccountType: "mongodb",
	Spec: target.Spec{
		Name:  "MongoDB",
		Image: "mongo:7.0.14",
		Env:   map[string]string{"MONGO_INITDB_ROOT_USERNAME": "root", "MONGO_INITDB_ROOT_PASSWORD": mongoRoot},
		Port:  27017,
		// The entrypoint restarts mongod after creating the root user.
		Ready: infra.ForAll(infra.ForLog("MongoDB init process complete"),
			infra.ForExec([]string{"mongosh", "--quiet", "-u", "root", "-p", mongoRoot, "--eval", "db.runCommand({ping: 1})"})),
		StartupTimeout: 3 * time.Minute,
	},
	AdminUser: "root", AdminPassword: mongoRoot,
	VerifiesOnCreate: true, Refusal: "Authentication failed",
	connection: func(host string, port int) map[string]any {
		return map[string]any{
			"connectionString": "mongodb://" + host + ":" + strconv.Itoa(port), "database": "admin",
			"sslEnabled": false, "sslRejectUnauthorized": false,
		}
	},
	credentials: passwordCredentials,
	createUser: func(u, p string) []string {
		return mongoEval(fmt.Sprintf(`db.getSiblingDB("admin").createUser({user: %q, pwd: %q, roles: [{role: "read", db: "admin"}]})`, u, p))
	},
	setPassword: func(u, p string) []string {
		return mongoEval(fmt.Sprintf(`db.getSiblingDB("admin").changeUserPassword(%q, %q)`, u, p))
	},
	login: func(u, p string) []string {
		return []string{"mongosh", "--quiet", "-u", u, "-p", p, "--authenticationDatabase", "admin", "--eval", "db.runCommand({ping: 1})"}
	},
}

const redisRoot = "rootpw"

func redisCLI(args ...string) []string {
	return append([]string{"redis-cli", "--no-auth-warning", "-a", redisRoot}, args...)
}

var Redis = Kind{
	AccountType: "redis",
	Spec: target.Spec{
		Name:    "Redis",
		Image:   "redis:7-alpine",
		Command: []string{"redis-server", "--requirepass", redisRoot},
		Port:    6379,
		Ready:   infra.ForExec([]string{"redis-cli", "--no-auth-warning", "-a", redisRoot, "ping"}),
	},
	AdminUser: "default", AdminPassword: redisRoot,
	VerifiesOnCreate: true, Refusal: "WRONGPASS",
	connection: func(host string, port int) map[string]any {
		c := hostPort(host, port)
		c["sslEnabled"] = false
		c["sslRejectUnauthorized"] = false
		return c
	},
	credentials: passwordCredentials,
	createUser:  func(u, p string) []string { return redisCLI("ACL", "SETUSER", u, "on", ">"+p, "~*", "+@all") },
	setPassword: func(u, p string) []string { return redisCLI("ACL", "SETUSER", u, "resetpass", ">"+p) },
	login: func(u, p string) []string {
		return sh(fmt.Sprintf("redis-cli --no-auth-warning --user %s -a '%s' ping | grep -qx PONG", u, p))
	},
}

const clickhouseRoot = "rootpw"

func clickhouseQuery(sql string) []string {
	return []string{"clickhouse-client", "--user", "root", "--password", clickhouseRoot, "--multiquery", "--query", sql}
}

var ClickHouse = Kind{
	AccountType: "clickhouse",
	Spec: target.Spec{
		Name:  "ClickHouse",
		Image: "clickhouse/clickhouse-server:25.12.5",
		Env: map[string]string{
			"CLICKHOUSE_USER": "root", "CLICKHOUSE_PASSWORD": clickhouseRoot, "CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT": "1",
		},
		Port:  8123,
		Ready: infra.ForExec(clickhouseQuery("SELECT 1")),
	},
	AdminUser: "root", AdminPassword: clickhouseRoot,
	VerifiesOnCreate: true, Refusal: "Authentication failed",
	connection: func(host string, port int) map[string]any {
		c := sqlConnection("default")(host, port)
		return c
	},
	credentials: passwordCredentials,
	createUser: func(u, p string) []string {
		return clickhouseQuery(fmt.Sprintf("CREATE USER %s IDENTIFIED WITH sha256_password BY '%s'; GRANT SELECT ON default.* TO %s", u, p, u))
	},
	setPassword: func(u, p string) []string {
		return clickhouseQuery(fmt.Sprintf("ALTER USER %s IDENTIFIED WITH sha256_password BY '%s'", u, p))
	},
	login: func(u, p string) []string {
		return []string{"clickhouse-client", "--user", u, "--password", p, "--query", "SELECT 1"}
	},
}

// SSH is a plain sshd that allows password logins.
var SSH = Kind{
	AccountType: "ssh",
	Spec: target.Spec{
		Name:  "SSH",
		Image: "alpine:3.20",
		Command: sh("apk add --no-cache openssh-server >/dev/null && ssh-keygen -A >/dev/null && " +
			"exec /usr/sbin/sshd -D -e -o PasswordAuthentication=yes -o KbdInteractiveAuthentication=no"),
		Port:           22,
		Ready:          infra.ForListeningPort("22/tcp"),
		StartupTimeout: 2 * time.Minute,
	},
	VerifiesOnCreate: true, Refusal: "unable to authenticate",
	connection: hostPort,
	credentials: func(u, p string) map[string]any {
		return map[string]any{"authMethod": "password", "username": u, "password": p}
	},
	createUser: func(u, p string) []string {
		return sh(fmt.Sprintf("adduser -D %s && echo '%s:%s' | chpasswd", u, u, p))
	},
	setPassword: func(u, p string) []string { return sh(fmt.Sprintf("echo '%s:%s' | chpasswd", u, p)) },
	login:       nil,
}

const mssqlSA = "Root_pw123!"

func sqlcmd(user, password, sql string) []string {
	return []string{"/opt/mssql-tools18/bin/sqlcmd", "-C", "-b", "-S", "localhost", "-U", user, "-P", password, "-Q", sql}
}

var MSSQL = Kind{
	AccountType: "mssql",
	Spec: target.Spec{
		Name:           "MSSQL",
		Image:          "mcr.microsoft.com/mssql/server:2022-CU16-ubuntu-22.04",
		Env:            map[string]string{"ACCEPT_EULA": "Y", "MSSQL_SA_PASSWORD": mssqlSA},
		Port:           1433,
		Ready:          infra.ForExec(sqlcmd("sa", mssqlSA, "SELECT 1")),
		StartupTimeout: 4 * time.Minute,
	},
	AdminUser: "sa", AdminPassword: mssqlSA,
	Rotates: true, VerifiesOnCreate: true, Refusal: "Login failed for user",
	connection: sqlConnection("master"),
	credentials: func(u, p string) map[string]any {
		return map[string]any{"authMethod": "sql-login", "username": u, "password": p}
	},
	createUser: func(u, p string) []string {
		return sqlcmd("sa", mssqlSA, fmt.Sprintf("CREATE LOGIN [%s] WITH PASSWORD = '%s', CHECK_POLICY = OFF", u, p))
	},
	setPassword: func(u, p string) []string {
		return sqlcmd("sa", mssqlSA, fmt.Sprintf("ALTER LOGIN [%s] WITH PASSWORD = '%s'", u, p))
	},
	login: func(u, p string) []string { return sqlcmd(u, p, "SELECT 1") },
}

const (
	oracleSystem  = "rootpw"
	oracleService = "FREEPDB1"
)

func sqlplus(user, password, sql string) []string {
	return []string{"sh", "-c", `printf 'WHENEVER SQLERROR EXIT FAILURE\n%s\nexit\n' "$1" | sqlplus -s -L "$2"`, "sh",
		sql, fmt.Sprintf(`%s/"%s"@localhost/%s`, user, password, oracleService)}
}

// Oracle's create route only opens a socket; a credential check proves the login.
var Oracle = Kind{
	AccountType: "oracledb",
	Spec: target.Spec{
		Name:           "Oracle",
		Image:          "gvenzl/oracle-free:23.6-slim-faststart",
		Env:            map[string]string{"ORACLE_PASSWORD": oracleSystem},
		Port:           1521,
		Ready:          infra.ForExec([]string{"healthcheck.sh"}),
		StartupTimeout: 5 * time.Minute,
	},
	AdminUser: "system", AdminPassword: oracleSystem,
	Rotates: true, Refusal: "ORA-01017",
	connection: func(host string, port int) map[string]any {
		return sqlConnection(oracleService)(host, port)
	},
	credentials: passwordCredentials,
	createUser: func(u, p string) []string {
		return sqlplus("system", oracleSystem, fmt.Sprintf(`CREATE USER %s IDENTIFIED BY "%s";
GRANT CREATE SESSION TO %s;`, u, p, u))
	},
	setPassword: func(u, p string) []string {
		return sqlplus("system", oracleSystem, fmt.Sprintf(`ALTER USER %s IDENTIFIED BY "%s";`, u, p))
	},
	login: func(u, p string) []string { return sqlplus(u, p, "SELECT 1 FROM dual;") },
}
