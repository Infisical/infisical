package unixlinuxlocalaccount

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

const sudo = "sudo -p '[sudo] password for %p: '"

var (
	sudoPrompt                  = regexp.MustCompile(`(?i)\[sudo\]`)
	anyPasswordPrompt           = regexp.MustCompile(`(?i)password`)
	newPasswordPrompt           = regexp.MustCompile(`(?i)new\s+password`)
	confirmPasswordPrompt       = regexp.MustCompile(`(?i)retype|re-?enter|again|new\s+password`)
	passwordChangeSucceeded     = regexp.MustCompile(`(?i)\b(?:success(?:fully)?|updated|changed)\b`)
	managedPasswordChangeFailed = regexp.MustCompile(`(?i)\bauthentication\s+failure\b|\bsorry\b|\bunknown\s+user\b|\buser\s+not\s+known\b|\bdoes\s+not\s+exist\b|\bunchanged\b`)
	selfPasswordChangeFailed    = regexp.MustCompile(`(?i)\berror\b|\bfail(?:ed|ure|s)?\b|\bunchanged\b`)
	suLoginFailed               = regexp.MustCompile(`(?i)\bauthentication\s+failure\b|\bincorrect\s+password\b|\bsu:`)
)

var errSudoPasswordRequired = errors.New("sudo is requesting a password but the app connection uses SSH key authentication. Configure the app connection with password authentication, or configure NOPASSWD in sudoers for this user.")

func passwdOverflow(t string) string {
	return fmt.Sprintf("Password change failed: the host sent more than %d KB of output without a recognized prompt. Output: %s", maxBufferSize/1024, t)
}

func passwdTimeout(t string) string { return "Password change timed out. Output: " + t }

type passwdStep int

const (
	awaitCurrentPasswordPrompt passwdStep = iota
	awaitNewPasswordPrompt
	awaitConfirmPrompt
	awaitResult
)

func (s passwdStep) String() string {
	switch s {
	case awaitCurrentPasswordPrompt:
		return "AwaitCurrentPasswordPrompt"
	case awaitNewPasswordPrompt:
		return "AwaitNewPasswordPrompt"
	case awaitConfirmPrompt:
		return "AwaitConfirmPrompt"
	default:
		return "AwaitResult"
	}
}

// passwdOutcome decides how a passwd conversation ended once the command closed.
func passwdOutcome(e *expect, step passwdStep, completed bool, failure string) error {
	if failure != "" && !completed {
		return fmt.Errorf("Password change failed: %s", failure)
	}
	if completed || step >= awaitResult {
		return nil
	}
	return fmt.Errorf("Password change incomplete (step: %s). Output: %s", step, e.transcript.read())
}

// advancePasswd answers the new and confirm password prompts and watches for the result; it is the
// part of passwd that is the same whoever changes the password.
func advancePasswd(e *expect, step *passwdStep, completed *bool, newPassword string) bool {
	switch *step {
	case awaitNewPasswordPrompt:
		if _, ok := e.match(newPasswordPrompt); ok {
			e.consume(newPasswordPrompt)
			e.write(newPassword + "\n")
			*step = awaitConfirmPrompt
			return true
		}
		return false
	case awaitConfirmPrompt:
		if _, ok := e.match(confirmPasswordPrompt); ok {
			e.consume(confirmPasswordPrompt)
			e.write(newPassword + "\n")
			*step = awaitResult
			return true
		}
		return false
	}
	if _, ok := e.match(passwordChangeSucceeded); ok {
		e.consume(passwordChangeSucceeded)
		*completed = true
		e.finish()
	}
	return false
}

// runManagedPasswordChange drives `passwd <user>` run by an administrator, answering sudo's prompt
// with the app connection's password.
func runManagedPasswordChange(ctx context.Context, term Terminal, newPassword, appConnectionPassword string) error {
	step := awaitNewPasswordPrompt
	completed := false
	failure := ""
	return runExpect(ctx, term, expectConfig{
		secrets: []string{newPassword, appConnectionPassword},
		advance: func(e *expect) bool {
			if at, ok := e.match(managedPasswordChangeFailed); ok {
				failure = e.transcript.redact(lineAt(e.unmatched, at))
				e.consume(managedPasswordChangeFailed)
				e.finish()
				return false
			}
			if step == awaitNewPasswordPrompt {
				if _, ok := e.match(sudoPrompt); ok {
					if appConnectionPassword == "" {
						e.fail(errSudoPasswordRequired)
						return false
					}
					e.consume(sudoPrompt)
					e.write(appConnectionPassword + "\n")
					return true
				}
			}
			return advancePasswd(e, &step, &completed, newPassword)
		},
		onClose:  func(e *expect) error { return passwdOutcome(e, step, completed, failure) },
		overflow: passwdOverflow,
		timeout:  passwdTimeout,
	})
}

// runSelfPasswordChange drives `passwd` run by the account itself, which asks for its current password first.
func runSelfPasswordChange(ctx context.Context, term Terminal, oldPassword, newPassword string) error {
	step := awaitCurrentPasswordPrompt
	completed := false
	failure := ""
	return runExpect(ctx, term, expectConfig{
		secrets: []string{oldPassword, newPassword},
		advance: func(e *expect) bool {
			if step >= awaitNewPasswordPrompt {
				if at, ok := e.match(selfPasswordChangeFailed); ok {
					failure = e.transcript.redact(lineAt(e.unmatched, at))
					e.consume(selfPasswordChangeFailed)
					e.finish()
					return false
				}
			}
			if step == awaitCurrentPasswordPrompt {
				if _, ok := e.match(anyPasswordPrompt); ok {
					e.consume(anyPasswordPrompt)
					e.write(oldPassword + "\n")
					step = awaitNewPasswordPrompt
					return true
				}
				return false
			}
			return advancePasswd(e, &step, &completed, newPassword)
		},
		onClose:  func(e *expect) error { return passwdOutcome(e, step, completed, failure) },
		overflow: passwdOverflow,
		timeout:  passwdTimeout,
	})
}

type suStep int

const (
	awaitSuPasswordPrompt suStep = iota
	awaitShellReady
	awaitWhoamiReply
)

// runSuLoginVerification signs in with `su - <user>` and checks the shell runs as that user.
func runSuLoginVerification(ctx context.Context, term Terminal, username, password string) error {
	whoamiReply := regexp.MustCompile(`(?i)` + regexp.QuoteMeta(username))
	step := awaitSuPasswordPrompt
	completed := false
	return runExpect(ctx, term, expectConfig{
		secrets: []string{password},
		advance: func(e *expect) bool {
			if step >= awaitShellReady {
				if at, ok := e.match(suLoginFailed); ok {
					diagnostic := e.transcript.redact(lineAt(e.unmatched, at))
					e.fail(fmt.Errorf("su authentication failed for user %s. Output: %s", username, diagnostic))
					return false
				}
			}
			switch step {
			case awaitSuPasswordPrompt:
				if _, ok := e.match(anyPasswordPrompt); ok {
					e.consume(anyPasswordPrompt)
					e.write(password + "\n")
					step = awaitShellReady
					return true
				}
				return false
			case awaitShellReady:
				if strings.TrimSpace(e.unmatched) == "" {
					return false
				}
				e.unmatched = ""
				e.write("whoami\n")
				step = awaitWhoamiReply
				return true
			}
			if whoamiReply.MatchString(e.unmatched) {
				completed = true
				e.write("exit\n")
				e.finish()
			}
			return false
		},
		onClose: func(e *expect) error {
			if completed {
				return nil
			}
			return fmt.Errorf("su verification failed for user %s. Output: %s", username, e.transcript.read())
		},
		overflow: func(t string) string {
			return fmt.Sprintf("su verification failed for user %s: the host sent more than %d KB of output without a recognized prompt. Output: %s", username, maxBufferSize/1024, t)
		},
		timeout: func(t string) string { return "su verification timed out. Output: " + t },
	})
}

// commandResult is the output of an administrator command and its exit status, nil when it sent none.
type commandResult struct {
	output   string
	exitCode *int
}

// runAdminCommand runs a command that may be prefixed with sudo, answering sudo's prompt once with
// the app connection's password.
func runAdminCommand(ctx context.Context, term Terminal, appConnectionPassword string) (commandResult, error) {
	var result commandResult
	sudoAnswered := false
	err := runExpect(ctx, term, expectConfig{
		secrets: []string{appConnectionPassword},
		advance: func(e *expect) bool {
			if _, ok := e.match(sudoPrompt); !ok {
				return false
			}
			if appConnectionPassword == "" {
				e.fail(errSudoPasswordRequired)
				return false
			}
			if sudoAnswered {
				e.fail(errors.New("sudo rejected the app connection password."))
				return false
			}
			e.consume(sudoPrompt)
			e.write(appConnectionPassword + "\n")
			sudoAnswered = true
			return true
		},
		onClose: func(e *expect) error {
			result = commandResult{output: e.transcript.read(), exitCode: term.ExitCode()}
			return nil
		},
		overflow: func(t string) string {
			return fmt.Sprintf("Command failed: the host sent more than %d KB of output without finishing. Output: %s", maxBufferSize/1024, t)
		},
		timeout: func(t string) string { return "Command timed out. Output: " + t },
	})
	return result, err
}
