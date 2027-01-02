package unixlinuxlocalaccount

import (
	"context"
	"errors"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	shellTimeout      = 15 * time.Second
	maxBufferSize     = 64 * 1024
	maxTranscriptSize = 4 * 1024
)

// Terminal is a command running on the host with a pseudo-terminal.
type Terminal interface {
	// Read returns io.EOF once the command has ended.
	Read(p []byte) (int, error)
	Write(p []byte) (int, error)
	// CloseWrite sends end of input, letting the command finish.
	CloseWrite() error
	// Close ends the command.
	Close() error
	// ExitCode is the command's exit status once Read returned io.EOF, nil when it sent none.
	ExitCode() *int
}

// transcript keeps the tail of what the host sent, for error messages with every known secret redacted.
type transcript struct {
	secrets   []string
	raw       string
	truncated bool
}

func newTranscript(secrets []string) *transcript {
	var known []string
	for _, s := range secrets {
		if s != "" {
			known = append(known, s)
		}
	}
	sort.SliceStable(known, func(i, j int) bool { return len(known[i]) > len(known[j]) })
	return &transcript{secrets: known}
}

func (t *transcript) append(chunk string) {
	t.raw += chunk
	if len(t.raw) > maxBufferSize {
		t.raw = t.raw[len(t.raw)-maxBufferSize:]
		t.truncated = true
	}
}

func (t *transcript) redact(value string) string {
	for _, s := range t.secrets {
		value = strings.ReplaceAll(value, s, "***")
	}
	return value
}

func (t *transcript) read() string {
	redacted := t.redact(t.raw)
	if len(redacted) > maxTranscriptSize {
		return "..." + redacted[len(redacted)-maxTranscriptSize:]
	}
	if t.truncated {
		return "..." + redacted
	}
	return redacted
}

// lineAt returns the trimmed line of text that holds index.
func lineAt(text string, index int) string {
	start := strings.LastIndex(text[:index], "\n") + 1
	end := strings.Index(text[index:], "\n")
	if end == -1 {
		return strings.TrimSpace(text[start:])
	}
	return strings.TrimSpace(text[start : index+end])
}

// expect is one conversation with a terminal: advance is called with everything the host sent and
// nothing has answered yet, and moves the conversation on by writing replies.
type expect struct {
	term       Terminal
	transcript *transcript
	unmatched  string
	closing    bool
	failed     error
}

// match returns where re first matches what nothing has answered yet.
func (e *expect) match(re *regexp.Regexp) (start int, ok bool) {
	loc := re.FindStringIndex(e.unmatched)
	if loc == nil {
		return 0, false
	}
	return loc[0], true
}

// consume drops what nothing has answered yet up to the end of re's first match.
func (e *expect) consume(re *regexp.Regexp) {
	if loc := re.FindStringIndex(e.unmatched); loc != nil {
		e.unmatched = e.unmatched[loc[1]:]
	}
}

func (e *expect) write(data string) { _, _ = e.term.Write([]byte(data)) }

// finish ends the input, then waits for the command to end on its own.
func (e *expect) finish() {
	e.closing = true
	_ = e.term.CloseWrite()
}

func (e *expect) fail(err error) {
	if e.failed == nil {
		e.failed = err
	}
}

type expectConfig struct {
	secrets  []string
	advance  func(e *expect) bool
	onClose  func(e *expect) error
	overflow func(transcript string) string
	timeout  func(transcript string) string
}

// runExpect holds the conversation until the command ends (then onClose decides the outcome), a
// step fails, the host sends too much without a recognized prompt, or the shell timeout passes
// before the conversation finished.
func runExpect(ctx context.Context, term Terminal, cfg expectConfig) error {
	return runExpectWithin(ctx, term, cfg, shellTimeout)
}

func runExpectWithin(ctx context.Context, term Terminal, cfg expectConfig, timeout time.Duration) error {
	e := &expect{term: term, transcript: newTranscript(cfg.secrets)}
	chunks := make(chan []byte)
	readErr := make(chan error, 1)
	done := make(chan struct{})
	defer close(done)
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := term.Read(buf)
			if n > 0 {
				chunk := append([]byte(nil), buf[:n]...)
				select {
				case chunks <- chunk:
				case <-done:
					return
				}
			}
			if err != nil {
				readErr <- err
				return
			}
		}
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	reject := func(err error) error {
		_ = term.Close()
		return err
	}
	var pending []byte
	for {
		select {
		case <-ctx.Done():
			return reject(ctx.Err())
		case <-timer.C:
			if e.closing {
				continue
			}
			return reject(errors.New(cfg.timeout(e.transcript.read())))
		case err := <-readErr:
			if len(pending) > 0 {
				e.transcript.append(string(pending))
			}
			if !errors.Is(err, io.EOF) {
				return reject(fmt.Errorf("Stream error: %s", err.Error()))
			}
			return cfg.onClose(e)
		case chunk := <-chunks:
			if e.closing {
				continue
			}
			var text string
			text, pending = decodeUTF8(append(pending, chunk...))
			if text == "" {
				continue
			}
			e.transcript.append(text)
			e.unmatched += text
			for !e.closing && e.failed == nil && cfg.advance(e) {
			}
			if e.failed != nil {
				return reject(e.failed)
			}
			if e.closing {
				timer.Stop()
			} else if len(e.unmatched) > maxBufferSize {
				return reject(errors.New(cfg.overflow(e.transcript.read())))
			}
		}
	}
}

// decodeUTF8 splits b into the text it completes and the bytes of a character the host has not
// finished sending, the way a streaming decoder does when output arrives in network-sized chunks.
func decodeUTF8(b []byte) (string, []byte) {
	for i := len(b) - 1; i >= 0 && i >= len(b)-utf8.UTFMax; i-- {
		if utf8.RuneStart(b[i]) {
			if !utf8.FullRune(b[i:]) {
				return strings.ToValidUTF8(string(b[:i]), "\uFFFD"), append([]byte(nil), b[i:]...)
			}
			break
		}
	}
	return strings.ToValidUTF8(string(b), "\uFFFD"), nil
}
