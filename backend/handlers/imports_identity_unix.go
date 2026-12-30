//go:build unix

package handlers

import (
	"io/fs"
	"reflect"
	"syscall"
	"time"
)

const maxSafeUnixTimestampSec = 9_000_000_000 // ~year 2255, safely within int64 UnixNano

var unixStatCtimeIndex = func() []int {
	statType := reflect.TypeOf(syscall.Stat_t{})
	tsType := reflect.TypeOf(syscall.Timespec{})
	for _, name := range []string{"Ctim", "Ctimespec"} {
		if field, ok := statType.FieldByName(name); ok && field.Type == tsType {
			return field.Index
		}
	}
	return nil
}()

func inspectImportFileIdentity(info fs.FileInfo) importFileIdentity {
	if info == nil {
		return importFileIdentity{}
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil {
		return importFileIdentity{}
	}
	dev := uint64(stat.Dev)
	ino := uint64(stat.Ino)
	ctimeNano := unixStatCtimeNano(stat)
	return importFileIdentity{
		Device:        dev,
		Inode:         ino,
		CtimeUnixNano: ctimeNano,
		Strong:        ino != 0 && ctimeNano > 0,
	}
}

func unixStatCtimeNano(stat *syscall.Stat_t) int64 {
	if stat == nil || len(unixStatCtimeIndex) == 0 {
		return 0
	}
	ts, ok := reflect.ValueOf(stat).Elem().FieldByIndex(unixStatCtimeIndex).Interface().(syscall.Timespec)
	if !ok {
		return 0
	}
	sec, nsec := ts.Unix()
	if sec <= 0 || sec > maxSafeUnixTimestampSec || nsec < 0 || nsec >= int64(time.Second) {
		return 0
	}
	return sec*int64(time.Second) + nsec
}
