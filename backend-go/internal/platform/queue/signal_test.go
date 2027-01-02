package queue_test

import (
	"os"
	"os/signal"
	"syscall"
	"testing"
	"time"

	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/platform/runmode"
)

// The process waits for Start before it closes the queue, so a Start that
// only returned on Close would hang every shutdown.
func TestStart_ReturnsOnTerminationSignal(t *testing.T) {
	svc, _ := newService(t, runmode.All())
	// Keeps the signal from ending the test binary if Start were not listening yet.
	guard := make(chan os.Signal, 1)
	signal.Notify(guard, syscall.SIGTERM)
	defer signal.Stop(guard)

	returned := make(chan error, 1)
	go func() { returned <- svc.Start(queue.ServerConfig{}) }()

	deadline := time.After(10 * time.Second)
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case err := <-returned:
			if err != nil {
				t.Fatalf("Start returned %v", err)
			}
			return
		case <-tick.C:
			if err := syscall.Kill(os.Getpid(), syscall.SIGTERM); err != nil {
				t.Fatal(err)
			}
		case <-deadline:
			t.Fatal("Start did not return after SIGTERM")
		}
	}
}
