//go:build !windows

package doctor

import "os/exec"

func startServer(cmd *exec.Cmd) (func(), error) {
	return func() {}, cmd.Start()
}
