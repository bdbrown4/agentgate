package doctor

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestRefuseResolvedBatchShims(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	t.Setenv("PATHEXT", ".EXE;.CMD;.BAT")
	for _, ext := range []string{".cmd", ".bat"} {
		name := "agentgate-fixture" + ext[1:]
		path := filepath.Join(dir, name+ext)
		if err := os.WriteFile(path, []byte("@exit /b 0\r\n"), 0600); err != nil {
			t.Fatal(err)
		}
		for _, program := range []string{name, path} {
			p, err := launch(t.Context(), []string{program, "https://fixture.test/?q=a&b=2"}, nil, time.Second)
			if p != nil {
				p.close()
			}
			if !errors.Is(err, errUsage) {
				t.Fatalf("did not refuse %s: %v", program, err)
			}
		}
	}
}

func TestDoctorRunnerFixture(t *testing.T) {
	switch os.Getenv("AGENTGATE_TEST_RUNNER") {
	case "leaf":
		time.Sleep(10 * time.Second) // bounded cleanup if the parent fails
		os.Exit(0)
	case "wrapper":
		cmd := exec.Command(os.Args[0], "-test.run=^TestDoctorRunnerFixture$")
		cmd.Env = append(os.Environ(), "AGENTGATE_TEST_RUNNER=leaf")
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		fmt.Printf("{\"pid\":%d}\n", cmd.Process.Pid)
		os.Exit(0) // runner exits, but the leaf remains active
	}
}

func TestStdioClosesRunnerDescendants(t *testing.T) {
	t.Setenv("AGENTGATE_TEST_RUNNER", "wrapper")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	p, err := launch(ctx, []string{os.Args[0], "-test.run=^TestDoctorRunnerFixture$"}, []string{"AGENTGATE_TEST_RUNNER"}, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	var m message
	select {
	case m = <-p.messages:
	case <-ctx.Done():
		p.close()
		t.Fatal("wrapper did not start")
	}
	pid, ok := obj(m.data)["pid"].(float64)
	if !ok || pid <= 0 {
		p.close()
		t.Fatal("missing child id", m.err)
	}
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		p.close()
		t.Fatal(err)
	}
	defer windows.CloseHandle(handle)
	p.close()
	if status, err := windows.WaitForSingleObject(handle, 2000); err != nil || status != windows.WAIT_OBJECT_0 {
		t.Fatalf("server remained active after wrapper exited: %d %v", status, err)
	}
}
