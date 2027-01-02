package server

import (
	"bytes"
	"context"
	"errors"
	"io"

	"golang.org/x/crypto/ssh"

	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	providersservice "github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/unixlinuxlocalaccount"
)

// rotationSSHDialer opens SSH sessions to an SSH app connection's host.
type rotationSSHDialer struct {
	lookups     *providersservice.Lookups
	connection  *appconnmodels.Revealed
	credentials []byte
}

func (d *rotationSSHDialer) Connect(ctx context.Context, login *unixlinuxlocalaccount.Login) (unixlinuxlocalaccount.Host, error) {
	var as *providersservice.SQLLogin
	if login != nil {
		as = &providersservice.SQLLogin{Username: login.Username, Password: login.Password}
	}
	client, err := d.lookups.DialSSH(ctx, d.credentials, d.connection.Method, as)
	if err != nil {
		return nil, err
	}
	return &rotationSSHHost{client: client}, nil
}

func sshConnectionOf(connection *appconnmodels.Revealed) unixlinuxlocalaccount.Connection {
	c := unixlinuxlocalaccount.Connection{Username: connection.Credentials.String("username")}
	if connection.Method == "password" {
		c.Password = connection.Credentials.String("password")
	}
	if blocked, ok := connection.Configuration["blockedUsers"].(string); ok {
		c.BlockedUsers = blocked
	}
	return c
}

type rotationSSHHost struct {
	client *ssh.Client
}

func (h *rotationSSHHost) Exec(ctx context.Context, command string) (string, string, int, error) {
	session, err := h.client.NewSession()
	if err != nil {
		return "", "", 0, err
	}
	defer session.Close() //nolint:errcheck // The command has ended.
	stop := context.AfterFunc(ctx, func() { _ = session.Close() })
	defer stop()
	var stdout, stderr bytes.Buffer
	session.Stdout, session.Stderr = &stdout, &stderr
	err = session.Run(command)
	if ctx.Err() != nil {
		return "", "", 0, errors.New("Command did not finish within 15s")
	}
	var exit *ssh.ExitError
	var missing *ssh.ExitMissingError
	switch {
	case errors.As(err, &exit):
		return stdout.String(), stderr.String(), exit.ExitStatus(), nil
	case errors.As(err, &missing):
		return stdout.String(), stderr.String(), 1, nil
	case err != nil:
		return "", "", 0, err
	}
	return stdout.String(), stderr.String(), 0, nil
}

func (h *rotationSSHHost) Terminal(_ context.Context, command string) (unixlinuxlocalaccount.Terminal, error) {
	session, err := h.client.NewSession()
	if err != nil {
		return nil, errors.New("SSH exec error: " + err.Error())
	}
	if err := session.RequestPty("vt100", 24, 80, ssh.TerminalModes{ssh.ECHO: 1}); err != nil {
		_ = session.Close()
		return nil, errors.New("SSH exec error: " + err.Error())
	}
	stdin, err := session.StdinPipe()
	if err != nil {
		_ = session.Close()
		return nil, err
	}
	stdout, err := session.StdoutPipe()
	if err != nil {
		_ = session.Close()
		return nil, err
	}
	if err := session.Start(command); err != nil {
		_ = session.Close()
		return nil, errors.New("SSH exec error: " + err.Error())
	}
	return &rotationSSHTerminal{session: session, stdin: stdin, stdout: stdout}, nil
}

func (h *rotationSSHHost) Close() error { return h.client.Close() }

type rotationSSHTerminal struct {
	session  *ssh.Session
	stdin    io.WriteCloser
	stdout   io.Reader
	exitCode *int
}

func (t *rotationSSHTerminal) Read(p []byte) (int, error) {
	n, err := t.stdout.Read(p)
	if errors.Is(err, io.EOF) {
		t.wait()
	}
	return n, err
}

func (t *rotationSSHTerminal) wait() {
	err := t.session.Wait()
	var exit *ssh.ExitError
	code := 0
	switch {
	case errors.As(err, &exit):
		code = exit.ExitStatus()
	case err != nil:
		return
	}
	t.exitCode = &code
}

func (t *rotationSSHTerminal) Write(p []byte) (int, error) { return t.stdin.Write(p) }
func (t *rotationSSHTerminal) CloseWrite() error           { return t.stdin.Close() }
func (t *rotationSSHTerminal) Close() error                { return t.session.Close() }
func (t *rotationSSHTerminal) ExitCode() *int              { return t.exitCode }
