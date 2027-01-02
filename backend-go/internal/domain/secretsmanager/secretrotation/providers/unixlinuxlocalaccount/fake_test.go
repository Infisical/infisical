package unixlinuxlocalaccount

import (
	"context"
	"io"
	"strings"
	"sync"
)

// fakeTerminal plays a host: it sends greeting, then answers each line written to it with the
// next reply, and ends when the replies run out or the input is closed.
type fakeTerminal struct {
	mu       sync.Mutex
	out      chan string
	rest     string
	replies  []string
	written  []string
	exitCode *int
	closed   bool
	// hang keeps the command running after its input ends.
	hang bool
	// onClose sees every line written, once the command ends.
	onClose func(lines []string)
}

func newFakeTerminal(greeting string, replies ...string) *fakeTerminal {
	t := &fakeTerminal{out: make(chan string, 64), replies: replies}
	if greeting != "" {
		t.out <- greeting
	}
	return t
}

func (t *fakeTerminal) Read(p []byte) (int, error) {
	if t.rest == "" {
		chunk, ok := <-t.out
		if !ok {
			return 0, io.EOF
		}
		t.rest = chunk
	}
	n := copy(p, t.rest)
	t.rest = t.rest[n:]
	return n, nil
}

func (t *fakeTerminal) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return 0, io.ErrClosedPipe
	}
	t.written = append(t.written, strings.TrimSuffix(string(p), "\n"))
	if len(t.replies) > 0 {
		t.out <- t.replies[0]
		t.replies = t.replies[1:]
	}
	return len(p), nil
}

func (t *fakeTerminal) CloseWrite() error {
	if t.hang {
		return nil
	}
	return t.Close()
}

func (t *fakeTerminal) Close() error {
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		return nil
	}
	t.closed = true
	lines := append([]string(nil), t.written...)
	t.mu.Unlock()
	if t.onClose != nil {
		t.onClose(lines)
	}
	close(t.out)
	return nil
}

func (t *fakeTerminal) ExitCode() *int { return t.exitCode }

func (t *fakeTerminal) lines() []string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return append([]string(nil), t.written...)
}

type fakeHost struct {
	h         *fakeHosts
	login     *Login
	terminals []string
}

func (h *fakeHost) Exec(_ context.Context, command string) (string, string, int, error) {
	h.h.mu.Lock()
	defer h.h.mu.Unlock()
	h.h.commands = append(h.h.commands, command)
	if command == "uname -s" {
		return h.h.uname + "\n", "", 0, nil
	}
	return "", "", 1, nil
}

func (h *fakeHost) Terminal(_ context.Context, command string) (Terminal, error) {
	h.h.mu.Lock()
	defer h.h.mu.Unlock()
	h.h.commands = append(h.h.commands, command)
	for prefix, script := range h.h.terminals {
		if strings.Contains(command, prefix) {
			return script(h.login), nil
		}
	}
	return newFakeTerminal(""), nil
}

func (h *fakeHost) Close() error { return nil }

// fakeHosts is the SSH server: passwords holds each account's password, and terminals scripts
// the commands run with a terminal, keyed by a part of the command.
type fakeHosts struct {
	mu        sync.Mutex
	passwords map[string]string
	uname     string
	terminals map[string]func(login *Login) Terminal
	commands  []string
	logins    []string
	// noPasswordLogin refuses every password login but the connection's own.
	noPasswordLogin bool
}

func (f *fakeHosts) Connect(_ context.Context, login *Login) (Host, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if login == nil {
		f.logins = append(f.logins, "connection")
		return &fakeHost{h: f}, nil
	}
	f.logins = append(f.logins, login.Username)
	if f.noPasswordLogin || f.passwords[login.Username] != login.Password {
		return nil, errAuth
	}
	return &fakeHost{h: f, login: login}, nil
}

var errAuth = &authError{}

type authError struct{}

func (*authError) Error() string { return "All configured authentication methods failed" }
