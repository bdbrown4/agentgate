package doctor

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode/utf16"
)

var errTimeout = errors.New("request deadline reached")

type message struct {
	data any
	err  error
}
type pipe struct {
	ctx          context.Context
	cancel       context.CancelFunc
	child        *exec.Cmd
	endTree      func()
	input        io.WriteCloser
	output       io.ReadCloser
	messages     chan message
	timeout      time.Duration
	expiredProbe int
}

// Windows npm shims run through the shell. Resolve the JS entry next to the
// first Node installation on an explicit, absolute PATH instead.
func npx(args []string) ([]string, error) {
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if !filepath.IsAbs(dir) {
			continue
		}
		node := filepath.Join(dir, "node.exe")
		if info, err := os.Stat(node); err == nil && info.Mode().IsRegular() {
			script := filepath.Join(dir, "node_modules", "npm", "bin", "npx-cli.js")
			if info, err := os.Stat(script); err == nil && info.Mode().IsRegular() {
				return append([]string{node, script}, args...), nil
			}
			break
		}
	}
	return nil, errTransport
}

func launch(ctx context.Context, command, extra []string, timeout time.Duration) (*pipe, error) {
	keep := []string{"HOME", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "USER"}
	if runtime.GOOS == "windows" {
		keep = []string{"APPDATA", "COMSPEC", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "PATH", "PATHEXT",
			"PROGRAMFILES", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "WINDIR"}
		if strings.EqualFold(command[0], "npx") || strings.EqualFold(command[0], "npx.cmd") {
			resolved, err := npx(command[1:])
			if err != nil {
				return nil, err
			}
			command = resolved
		} else {
			// Bare names may resolve via PATHEXT to a shell script. Check
			// the actual executable and pin it before starting the process.
			if batchShim(command[0]) {
				return nil, errUsage
			}
			program, err := exec.LookPath(command[0])
			if err != nil {
				return nil, errTransport
			}
			if batchShim(program) {
				return nil, errUsage
			}
			command = append([]string{program}, command[1:]...)
		}
	}
	ctx, cancel := context.WithCancel(ctx)
	cmd := exec.CommandContext(ctx, command[0], command[1:]...)
	cmd.Env = []string{}
	for _, name := range keep {
		if v, ok := os.LookupEnv(name); ok && !strings.HasPrefix(v, "()") {
			cmd.Env = append(cmd.Env, name+"="+v)
		}
	}
	for _, name := range extra {
		v, ok := os.LookupEnv(name)
		if !ok {
			cancel()
			return nil, errUsage
		}
		if !strings.HasPrefix(v, "()") {
			cmd.Env = append(cmd.Env, name+"="+v)
		}
	}
	input, e := cmd.StdinPipe()
	if e != nil {
		cancel()
		return nil, errTransport
	}
	output, e := cmd.StdoutPipe()
	if e != nil {
		cancel()
		input.Close()
		return nil, errTransport
	}
	endTree, err := startServer(cmd)
	if err != nil {
		cancel()
		input.Close()
		output.Close()
		return nil, errTransport
	}
	p := &pipe{ctx: ctx, cancel: cancel, child: cmd, endTree: endTree, input: input, output: output, messages: make(chan message), timeout: timeout}
	go p.read()
	return p, nil
}

func batchShim(program string) bool {
	ext := strings.ToLower(filepath.Ext(strings.TrimRight(program, " .")))
	return ext == ".cmd" || ext == ".bat"
}

func (p *pipe) read() {
	defer close(p.messages)
	reader := bufio.NewReaderSize(p.output, (1<<20)+1)
	total := 0
	for n := 1; ; n++ {
		line, err := reader.ReadSlice('\n')
		total += len(line)
		var m message
		switch {
		case n > 2048 || total > 8<<20 || len(line) > 1<<20:
			m.err = errProtocol
		case err != nil:
			m.err = errTransport
		default:
			m.data, m.err = decode(line, false)
		}
		select {
		case p.messages <- m:
		case <-p.ctx.Done():
			return
		}
		if m.err != nil {
			return
		}
	}
}

func (*pipe) sessionID() string { return "" }

func (p *pipe) write(data object, timer *time.Timer) error {
	sent := make(chan error, 1)
	go func() { sent <- json.NewEncoder(p.input).Encode(data) }()
	select {
	case err := <-sent:
		if err != nil {
			return errTransport
		}
	case <-timer.C:
		return errTransport
	case <-p.ctx.Done():
		return errTransport
	}
	return nil
}

func (p *pipe) send(data object, version string) (object, error) {
	timer := time.NewTimer(p.timeout)
	defer timer.Stop()
	if err := p.write(data, timer); err != nil {
		return nil, err
	}
	id, ok := data["id"].(int)
	if !ok {
		return nil, nil
	}
	for {
		select {
		case m, open := <-p.messages:
			if !open {
				return nil, errTransport
			}
			if m.err != nil {
				return nil, m.err
			}
			msg := obj(m.data)
			if msg["jsonrpc"] != "2.0" {
				return nil, errProtocol
			}
			if has(msg, "method") {
				if str(msg["method"]) == "" || has(msg, "result") || has(msg, "error") ||
					(has(msg, "params") && obj(msg["params"]) == nil) {
					return nil, errProtocol
				}
				if !has(msg, "id") {
					continue
				}
				validID := integer(msg["id"]) || (hasString(msg, "id") && len(utf16.Encode([]rune(str(msg["id"])))) <= 256)
				if data["method"] == "server/discover" || version == modern || !validID {
					return nil, errProtocol
				}
				reply := object{"jsonrpc": "2.0", "id": msg["id"]}
				if msg["method"] == "ping" {
					reply["result"] = object{}
				} else {
					reply["error"] = object{"code": -32601, "message": "Method not found"}
				}
				if err := p.write(reply, timer); err != nil {
					return nil, err
				}
				continue
			}
			// Only one delayed reply to a timed-out discovery probe may
			// precede the outstanding response on this dedicated pipe.
			if p.expiredProbe != 0 && msg["id"] == float64(p.expiredProbe) {
				p.expiredProbe = 0
				continue
			}
			if msg["id"] != float64(id) {
				return nil, errProtocol
			}
			return unpack(m.data, id)
		case <-timer.C:
			if data["method"] == "server/discover" {
				p.expiredProbe = id
			}
			return nil, errTimeout
		case <-p.ctx.Done():
			return nil, errTransport
		}
	}
}

func (p *pipe) close() {
	defer p.endTree()
	p.input.Close()
	p.output.Close()
	done := make(chan struct{})
	go func() { _ = p.child.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(400 * time.Millisecond):
		p.cancel()
		<-done
	}
	p.cancel()
}
