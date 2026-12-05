// Package target runs a server Infisical manages accounts on, one container per spec name.
package target

import (
	"context"
	"fmt"
	"time"

	"github.com/Infisical/infisical/tests/infra"
)

const Key = infra.ModuleKey("target")

// Spec is everything that differs between kinds of target.
type Spec struct {
	Name           string
	Image          string
	Command        []string
	Env            map[string]string
	Port           int
	Ready          infra.Ready
	StartupTimeout time.Duration
}

type module struct{ spec Spec }

func Module(spec Spec) infra.Module { return &module{spec: spec} }

// KeyFor is the key a spec's module registers under.
func KeyFor(name string) infra.ModuleKey { return Key + infra.ModuleKey(":"+name) }

func (m *module) Key() infra.ModuleKey        { return KeyFor(m.spec.Name) }
func (m *module) Requires() []infra.ModuleKey { return nil }
func (m *module) Name() infra.NameParts {
	return infra.NameParts{Module: "target", Instance: m.spec.Name}
}

func (m *module) Start(ctx context.Context, d infra.Deps) (infra.Handle, error) {
	c, err := d.Run(ctx, infra.ContainerSpec{
		Image:          m.spec.Image,
		Command:        m.spec.Command,
		Env:            m.spec.Env,
		Ports:          []int{m.spec.Port},
		Ready:          m.spec.Ready,
		StartupTimeout: m.spec.StartupTimeout,
	})
	if err != nil {
		return nil, fmt.Errorf("starting the %s target: %w", m.spec.Name, err)
	}
	return &Handle{c: c, port: m.spec.Port}, nil
}

// Handle is a running target.
type Handle struct {
	c    infra.Container
	port int
}

func (h *Handle) Endpoint(m infra.Mode) infra.Endpoint { return h.c.Endpoint(m, h.port) }
func (h *Handle) Stop(ctx context.Context) error       { return h.c.Stop(ctx) }

// Exec runs a command in the target as its image's default user.
func (h *Handle) Exec(ctx context.Context, cmd ...string) (string, error) {
	code, out, err := h.c.Exec(ctx, cmd)
	if err != nil {
		return out, err
	}
	if code != 0 {
		return out, fmt.Errorf("%v exited %d: %s", cmd, code, out)
	}
	return out, nil
}
