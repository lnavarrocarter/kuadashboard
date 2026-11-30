package main

import (
	"errors"
	"os"
	"syscall"
)

func checkPrivate(_ string, info os.FileInfo) error {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || (stat.Uid != uint32(os.Geteuid()) && stat.Uid != 0) || info.Mode().Perm()&0077 != 0 {
		return errors.New("agent files require owner-only permissions (0700 directories, 0600 files)")
	}

	return nil
}

func lockState(dir string) (*os.File, error) {
	file, err := os.OpenFile(dir+"/agent.lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, errors.New("cannot open agent lock")
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		file.Close()
		return nil, errors.New("another agent is using this state directory")
	}
	return file, nil
}
