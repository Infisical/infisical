package tunnel

import (
	"context"
	"io"
	"net"
	"strings"
	"sync"
)

// proxy forwards each loopback connection through its own tunnel to the gateway.
type proxy struct {
	client   *Client
	target   Target
	opts     Options
	listener net.Listener
	cancel   context.CancelFunc
	wg       sync.WaitGroup

	mu              sync.Mutex
	conns           map[net.Conn]struct{}
	transportErrors []string
	established     bool
}

func (p *proxy) serve(ctx context.Context) {
	defer p.wg.Done()
	for {
		client, err := p.listener.Accept()
		if err != nil {
			return
		}
		p.wg.Add(1)
		go p.forward(ctx, client)
	}
}

func (p *proxy) forward(ctx context.Context, client net.Conn) {
	defer p.wg.Done()
	if !p.track(client) {
		_ = client.Close()
		return
	}
	defer p.untrack(client)

	upstream, err := p.client.open(ctx, p.target, p.opts)
	if err != nil {
		p.mu.Lock()
		p.transportErrors = append(p.transportErrors, err.Error())
		p.mu.Unlock()
		_ = client.Close()
		return
	}
	p.mu.Lock()
	p.established = true
	p.mu.Unlock()
	if !p.track(upstream) {
		_ = upstream.Close()
		_ = client.Close()
		return
	}
	defer p.untrack(upstream)

	done := make(chan struct{}, 2)
	pipe := func(dst, src net.Conn) {
		_, _ = io.Copy(dst, src)
		done <- struct{}{}
	}
	go pipe(upstream, client)
	go pipe(client, upstream)
	<-done
	_ = client.Close()
	_ = upstream.Close()
	<-done
}

// track refuses a connection once the proxy is closing, so close never misses one.
func (p *proxy) track(conn net.Conn) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.conns == nil {
		return false
	}
	p.conns[conn] = struct{}{}
	return true
}

func (p *proxy) untrack(conn net.Conn) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.conns, conn)
}

func (p *proxy) transportError() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return strings.Join(p.transportErrors, ",")
}

func (p *proxy) establishedChannel() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.established
}

func (p *proxy) close() {
	p.cancel()
	_ = p.listener.Close()
	p.mu.Lock()
	conns := p.conns
	p.conns = nil
	p.mu.Unlock()
	for conn := range conns {
		_ = conn.Close()
	}
	p.wg.Wait()
}
