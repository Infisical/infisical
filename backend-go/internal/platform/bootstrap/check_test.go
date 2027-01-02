package bootstrap

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"io"
	"net"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestWelcomeMessage_NewInstance(t *testing.T) {
	require.Equal(t,
		"Welcome to Infisical\n\nCreate your Infisical administrator account at:\nhttp://localhost:8080/admin/signup\n\n",
		WelcomeMessage(false, "", 8080))
}

func TestWelcomeMessage_InitializedInstance(t *testing.T) {
	require.Equal(t,
		"Welcome back!\n\nTo access Infisical Administrator Panel open\nhttps://app.example.com/admin\n\nTo access Infisical server\nhttps://app.example.com\n\n",
		WelcomeMessage(true, "https://app.example.com", 8080))
}

func TestCheck_DevelopmentModeSkipsChecks(t *testing.T) {
	var out bytes.Buffer

	Check(context.Background(), &CheckOptions{
		Out: &out, DevelopmentMode: true,
		VerifySMTP: func(context.Context) error { t.Fatal("SMTP must not be checked"); return nil },
	})

	require.Equal(t, "Development mode. Skipping initial check\n", out.String())
}

// smtpTestPass is a fixture for the fake server below, not a credential.
const smtpTestPass = "fixture"

// fakeSMTPServer speaks enough SMTP for a verify: greeting, EHLO, AUTH, QUIT.
func fakeSMTPServer(t *testing.T, acceptPassword string) (host string, port int) {
	t.Helper()
	ln, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = conn.Close() }()
				reply := func(line string) { _, _ = io.WriteString(conn, line+"\r\n") }
				reply("220 fake ESMTP")
				lines := bufio.NewScanner(conn)
				for lines.Scan() {
					cmd := lines.Text()
					switch {
					case strings.HasPrefix(cmd, "EHLO"):
						reply("250-fake")
						reply("250 AUTH PLAIN")
					case strings.HasPrefix(cmd, "AUTH PLAIN "):
						if strings.HasSuffix(cmd, acceptPassword) {
							reply("235 ok")
						} else {
							reply("535 bad credentials")
						}
					case cmd == "QUIT":
						reply("221 bye")
						return
					default:
						reply("502 unsupported")
					}
				}
			}()
		}
	}()
	addr := ln.Addr().(*net.TCPAddr)
	return addr.IP.String(), addr.Port
}

func TestVerifySMTP_AuthenticatesWithoutSendingMail(t *testing.T) {
	accepted := base64.StdEncoding.EncodeToString([]byte("\x00mailer\x00" + smtpTestPass))
	host, port := fakeSMTPServer(t, accepted)

	settings := SMTPSettings{Host: host, Port: port, Username: "mailer", Password: smtpTestPass, IgnoreTLS: true}
	rejected := settings
	rejected.Password = smtpTestPass + "-typo"

	ok := VerifySMTP(context.Background(), &settings)
	wrongPassword := VerifySMTP(context.Background(), &rejected)
	tlsRequired := VerifySMTP(context.Background(), &SMTPSettings{Host: host, Port: port, RequireTLS: true})

	require.NoError(t, ok)
	require.ErrorContains(t, wrongPassword, "authenticating")
	require.ErrorContains(t, tlsRequired, "STARTTLS")
}

func TestVerifySMTP_UnreachableServer(t *testing.T) {
	ln, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	port := ln.Addr().(*net.TCPAddr).Port
	require.NoError(t, ln.Close())

	err = VerifySMTP(context.Background(), &SMTPSettings{Host: "127.0.0.1", Port: port})

	require.ErrorContains(t, err, "connecting")
}
