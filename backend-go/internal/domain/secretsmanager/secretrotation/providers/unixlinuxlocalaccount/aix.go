package unixlinuxlocalaccount

import (
	"context"
	"fmt"
	"regexp"
	"strings"
)

const (
	aixSecurityPasswdFile = "/etc/security/passwd"
	// AIX adds ADMCHG to an account's flags whenever root or the security group sets its password,
	// forcing a change at next login that a non-interactive SSH login cannot see.
	aixAdminChangeFlag = "ADMCHG"
)

var (
	aixPasswordFlags    = regexp.MustCompile(`flags=([^\r\n]*)`)
	aixPasswordFlagName = regexp.MustCompile(`^[A-Za-z0-9_]+$`)
)

// parseAixPasswordFlags reads the flags lssec printed. The flags are written back into a shell
// command, so anything but plain flag names is refused (ok false).
func parseAixPasswordFlags(lssecOutput string) (flags []string, ok bool) {
	m := aixPasswordFlags.FindStringSubmatch(lssecOutput)
	if m == nil {
		return nil, false
	}
	flags = []string{}
	for _, flag := range strings.Split(m[1], ",") {
		if flag = strings.TrimSpace(flag); flag != "" {
			if !aixPasswordFlagName.MatchString(flag) {
				return nil, false
			}
			flags = append(flags, flag)
		}
	}
	return flags, true
}

// aixFlags reads and writes the target account's AIX password flags as the app connection user.
type aixFlags struct {
	targetUsername string
	useSudo        bool
	run            func(ctx context.Context, command string) (commandResult, error)
}

func (a *aixFlags) read(ctx context.Context) ([]string, bool, string, error) {
	res, err := a.run(ctx, fmt.Sprintf("lssec -f %s -s %s -a flags", aixSecurityPasswdFile, a.targetUsername))
	if err != nil {
		return nil, false, "", err
	}
	if res.exitCode == nil || *res.exitCode != 0 {
		return nil, false, res.output, nil
	}
	flags, ok := parseAixPasswordFlags(res.output)
	return flags, ok, res.output, nil
}

func (a *aixFlags) write(ctx context.Context, flags []string) (bool, string, error) {
	res, err := a.run(ctx, fmt.Sprintf("chsec -f %s -s %s -a flags=%s", aixSecurityPasswdFile, a.targetUsername, strings.Join(flags, ",")))
	if err != nil {
		return false, "", err
	}
	return res.exitCode != nil && *res.exitCode == 0, res.output, nil
}

func (a *aixFlags) sudoHint() string {
	if a.useSudo {
		return " If sudo is restricted, allow lssec and chsec in sudoers for the app connection user."
	}
	return ""
}

// ensureWritable rewrites the flags unchanged, proving lssec and chsec both work before the password
// changes: a failure after passwd would leave a password nobody knows.
func (a *aixFlags) ensureWritable(ctx context.Context) error {
	notChanged := func(problem, output string) error {
		return fmt.Errorf("Could not %s the AIX password flags for user '%s', so the password was not changed. Infisical must clear the %s flag that AIX sets on every password an administrator changes.%s Output: %s",
			problem, a.targetUsername, aixAdminChangeFlag, a.sudoHint(), output)
	}
	flags, ok, output, err := a.read(ctx)
	if err != nil {
		return err
	}
	if !ok {
		return notChanged("read", output)
	}
	written, output, err := a.write(ctx, flags)
	if err != nil {
		return err
	}
	if !written {
		return notChanged("update", output)
	}
	return nil
}

// clearAdminChange removes the ADMCHG flag passwd just set.
func (a *aixFlags) clearAdminChange(ctx context.Context) error {
	fail := func(detail string) error {
		return fmt.Errorf("Password was changed but clearing the AIX %s flag for user '%s' failed, so the new password was not saved and the account will be forced to change its password at next login. Rotate the secret again to set a new password.%s %s",
			aixAdminChangeFlag, a.targetUsername, a.sudoHint(), detail)
	}
	flags, ok, output, err := a.read(ctx)
	if err != nil {
		return fail(err.Error())
	}
	if !ok {
		return fail("Output: " + output)
	}
	kept := make([]string, 0, len(flags))
	for _, flag := range flags {
		if flag != aixAdminChangeFlag {
			kept = append(kept, flag)
		}
	}
	if len(kept) == len(flags) {
		return nil
	}
	written, output, err := a.write(ctx, kept)
	if err != nil {
		return fail(err.Error())
	}
	if !written {
		return fail("Output: " + output)
	}
	return nil
}
