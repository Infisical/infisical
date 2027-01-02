package unixlinuxlocalaccount

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// managedPasswd scripts `passwd <user>` and records the password it was given in hosts.
func managedPasswd(hosts *fakeHosts, user string, sudoPrompt bool) func(*Login) Terminal {
	return func(*Login) Terminal {
		greeting := "New password: "
		replies := []string{"Retype new password: ", "passwd: password updated successfully\n"}
		if sudoPrompt {
			greeting = "[sudo] password for admin: "
			replies = append([]string{"New password: "}, replies...)
		}
		term := newFakeTerminal(greeting, replies...)
		term.onClose = func(lines []string) {
			if len(lines) >= 2 && lines[len(lines)-1] == lines[len(lines)-2] {
				hosts.mu.Lock()
				hosts.passwords[user] = lines[len(lines)-1]
				hosts.mu.Unlock()
			}
		}
		return term
	}
}

func newHosts() *fakeHosts {
	return &fakeHosts{passwords: map[string]string{"alice": "old"}, uname: "Linux", terminals: map[string]func(*Login) Terminal{}}
}

func newProvider(t *testing.T, hosts *fakeHosts, conn Connection, params string) *Provider {
	t.Helper()
	p, err := New(hosts, conn, json.RawMessage(params), 0)
	require.NoError(t, err)
	return p
}

func TestIssueChangesPasswordAsAdministrator(t *testing.T) {
	hosts := newHosts()
	hosts.terminals["passwd alice"] = managedPasswd(hosts, "alice", false)
	p := newProvider(t, hosts, Connection{Username: "admin"}, `{"username":"alice","passwordRequirements":{"length":12,"required":{"digits":1,"lowercase":1,"uppercase":1,"symbols":0}}}`)

	raw, err := p.Issue(context.Background(), nil)
	require.NoError(t, err)
	var c Credential
	require.NoError(t, json.Unmarshal(raw, &c))
	assert.Equal(t, "alice", c.Username)
	assert.Len(t, c.Password, 12)
	assert.Contains(t, hosts.commands, "LC_ALL=C passwd alice")
}

func TestIssueAnswersSudoWithConnectionPassword(t *testing.T) {
	hosts := newHosts()
	hosts.terminals["passwd alice"] = managedPasswd(hosts, "alice", true)
	p := newProvider(t, hosts, Connection{Username: "admin", Password: "admin-pw"}, `{"username":"alice","useSudo":true}`)
	_, err := p.Issue(context.Background(), nil)
	require.NoError(t, err)
	assert.Contains(t, hosts.commands, "LC_ALL=C sudo -p '[sudo] password for %p: ' passwd alice")
}

func TestIssueRefusesSudoPasswordWithSSHKey(t *testing.T) {
	hosts := newHosts()
	hosts.terminals["passwd alice"] = managedPasswd(hosts, "alice", true)
	p := newProvider(t, hosts, Connection{Username: "admin"}, `{"username":"alice","useSudo":true}`)
	_, err := p.Issue(context.Background(), nil)
	require.EqualError(t, err, errSudoPasswordRequired.Error())
	assert.Equal(t, "old", hosts.passwords["alice"])
}

func TestRotateRefusesConnectionAndBlockedUsers(t *testing.T) {
	hosts := newHosts()
	p := newProvider(t, hosts, Connection{Username: "alice"}, `{"username":"alice"}`)
	_, err := p.Rotate(context.Background(), json.RawMessage(`{"username":"alice","password":"old"}`), nil)
	require.EqualError(t, err, "Provided username is used in Infisical app connections.")

	p = newProvider(t, hosts, Connection{Username: "admin", BlockedUsers: "root, Alice"}, `{"username":"alice"}`)
	_, err = p.Rotate(context.Background(), json.RawMessage(`{"username":"alice","password":"old"}`), nil)
	require.EqualError(t, err, "Username 'alice' is blocked from rotation by the SSH connection configuration.")
	assert.Empty(t, hosts.logins)
}

func TestRotateSelfChangesPasswordAsTarget(t *testing.T) {
	hosts := newHosts()
	hosts.terminals["LC_ALL=C passwd"] = func(login *Login) Terminal {
		term := newFakeTerminal("Changing password for alice.\nCurrent password: ", "New password: ", "Retype new password: ", "passwd: password updated successfully\n")
		term.onClose = func(lines []string) {
			hosts.mu.Lock()
			if len(lines) == 3 && lines[0] == hosts.passwords[login.Username] {
				hosts.passwords[login.Username] = lines[2]
			}
			hosts.mu.Unlock()
		}
		return term
	}
	p := newProvider(t, hosts, Connection{Username: "admin"}, `{"username":"alice","rotationMethod":"login-as-target"}`)
	raw, err := p.Rotate(context.Background(), json.RawMessage(`{"username":"alice","password":"old"}`), nil)
	require.NoError(t, err)
	var c Credential
	require.NoError(t, json.Unmarshal(raw, &c))
	assert.Equal(t, c.Password, hosts.passwords["alice"])
	assert.Equal(t, "alice", hosts.logins[0])
}

func TestCheckFallsBackToSu(t *testing.T) {
	hosts := newHosts()
	hosts.noPasswordLogin = true
	hosts.terminals["su - alice"] = func(*Login) Terminal {
		return newFakeTerminal("Password: ", "alice@host:~$ ", "alice\nalice@host:~$ ")
	}
	p := newProvider(t, hosts, Connection{Username: "admin"}, `{"username":"alice"}`)
	require.NoError(t, p.Check(context.Background(), json.RawMessage(`{"username":"alice","password":"old"}`)))

	hosts.terminals["su - alice"] = func(*Login) Terminal {
		return newFakeTerminal("Password: ", "su: Authentication failure\n")
	}
	err := p.Check(context.Background(), json.RawMessage(`{"username":"alice","password":"old"}`))
	require.EqualError(t, err, "Failed to verify credentials. Direct SSH login failed: All configured authentication methods failed. Fallback su verification also failed: su authentication failed for user alice. Output: su: Authentication failure")
}

func TestManagedPasswordChangeReportsFailureRedacted(t *testing.T) {
	term := newFakeTerminal("New password: ", "Retype new password: ", "Sorry, passwords do not match secret-pw\n")
	err := runManagedPasswordChange(context.Background(), term, "secret-pw", "")
	require.EqualError(t, err, "Password change failed: new password: Sorry, passwords do not match ***")
}

func TestManagedPasswordChangeIncomplete(t *testing.T) {
	term := newFakeTerminal("Changing password\n")
	go func() { time.Sleep(10 * time.Millisecond); _ = term.Close() }()
	err := runManagedPasswordChange(context.Background(), term, "pw", "")
	require.EqualError(t, err, "Password change incomplete (step: AwaitNewPasswordPrompt). Output: Changing password\n")
}

func TestExpectTimesOutAndOverflows(t *testing.T) {
	term := newFakeTerminal("waiting")
	err := runExpectWithin(context.Background(), term, expectConfig{
		advance: func(*expect) bool { return false }, onClose: func(*expect) error { return nil },
		overflow: passwdOverflow, timeout: passwdTimeout,
	}, 20*time.Millisecond)
	require.EqualError(t, err, "Password change timed out. Output: waiting")

	term = newFakeTerminal(strings.Repeat("x", maxBufferSize+1))
	err = runExpect(context.Background(), term, expectConfig{
		advance: func(*expect) bool { return false }, onClose: func(*expect) error { return nil },
		overflow: passwdOverflow, timeout: passwdTimeout,
	})
	require.ErrorContains(t, err, "Password change failed: the host sent more than 64 KB of output without a recognized prompt. Output: ...xxx")
}

func TestExpectJoinsSplitPromptsAndCharacters(t *testing.T) {
	term := newFakeTerminal("New pass")
	term.out <- "word: "
	term.out <- "Retype new password: "
	term.out <- "passwd: password \xe2\x9c"
	term.out <- "\x93 updated\n"
	require.NoError(t, runManagedPasswordChange(context.Background(), term, "pw", ""))
	assert.Equal(t, []string{"pw", "pw"}, term.lines())
}

func TestParseAixPasswordFlags(t *testing.T) {
	flags, ok := parseAixPasswordFlags("alice flags=ADMCHG,NOCHECK\n")
	assert.True(t, ok)
	assert.Equal(t, []string{"ADMCHG", "NOCHECK"}, flags)
	flags, ok = parseAixPasswordFlags("alice flags=\n")
	assert.True(t, ok)
	assert.Empty(t, flags)
	_, ok = parseAixPasswordFlags("alice flags=ADMCHG;rm -rf /\n")
	assert.False(t, ok)
	_, ok = parseAixPasswordFlags("no flags here")
	assert.False(t, ok)
}

func TestAixClearsAdminChangeFlag(t *testing.T) {
	hosts := newHosts()
	hosts.uname = "AIX"
	zero := 0
	var written []string
	hosts.terminals["lssec"] = func(*Login) Terminal {
		term := newFakeTerminal("alice flags=ADMCHG,NOCHECK\n")
		term.exitCode = &zero
		go func() { time.Sleep(5 * time.Millisecond); _ = term.Close() }()
		return term
	}
	hosts.terminals["chsec"] = func(*Login) Terminal {
		term := newFakeTerminal("")
		term.exitCode = &zero
		go func() { time.Sleep(5 * time.Millisecond); _ = term.Close() }()
		return term
	}
	hosts.terminals["passwd alice"] = managedPasswd(hosts, "alice", false)
	p := newProvider(t, hosts, Connection{Username: "admin"}, `{"username":"alice"}`)
	_, err := p.Issue(context.Background(), nil)
	require.NoError(t, err)
	for _, c := range hosts.commands {
		if strings.Contains(c, "chsec") {
			written = append(written, c)
		}
	}
	assert.Equal(t, []string{
		"LC_ALL=C chsec -f /etc/security/passwd -s alice -a flags=ADMCHG,NOCHECK",
		"LC_ALL=C chsec -f /etc/security/passwd -s alice -a flags=NOCHECK",
	}, written)
}
