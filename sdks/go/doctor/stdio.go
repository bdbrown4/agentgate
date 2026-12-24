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
	ctx      context.Context
	cancel   context.CancelFunc
	child    *exec.Cmd
	input    io.WriteCloser
	output   io.ReadCloser
	messages chan message
	timeout  time.Duration
}

func launch(ctx context.Context, command, extra []string, timeout time.Duration) (*pipe, error) {
	if runtime.GOOS == "windows" {
		ext := strings.ToLower(filepath.Ext(command[0]))
		if ext == ".cmd" || ext == ".bat" {
			return nil, errUsage
		}
	}
	ctx, cancel := context.WithCancel(ctx)
	cmd := exec.CommandContext(ctx, command[0], command[1:]...)
	cmd.Env = []string{}
	for _, name := range []string{"HOME", "PATH", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "SystemRoot", "WINDIR", "LANG", "PATHEXT"} {
		if v, ok := os.LookupEnv(name); ok {
			cmd.Env = append(cmd.Env, name+"="+v)
		}
	}
	for _, name := range extra {
		v, ok := os.LookupEnv(name)
		if !ok {
			cancel()
			return nil, errUsage
		}
		cmd.Env = append(cmd.Env, name+"="+v)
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
	if cmd.Start() != nil {
		cancel()
		input.Close()
		output.Close()
		return nil, errTransport
	}
	p := &pipe{ctx, cancel, cmd, input, output, make(chan message), timeout}
	go p.read()
	return p, nil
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
			if msg := obj(m.data); has(msg, "method") && has(msg, "id") {
				validID := integer(msg["id"]) || (hasString(msg, "id") && len(utf16.Encode([]rune(str(msg["id"])))) <= 256)
				if data["method"] == "server/discover" || version == modern || !validID ||
					msg["jsonrpc"] != "2.0" || str(msg["method"]) == "" || has(msg, "result") ||
					has(msg, "error") || (has(msg, "params") && obj(msg["params"]) == nil) {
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
			out, err := unpack(m.data, id)
			if err != nil || out != nil {
				return out, err
			}
		case <-timer.C:
			return nil, errTimeout
		case <-p.ctx.Done():
			return nil, errTransport
		}
	}
}

func (p *pipe) close() {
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
