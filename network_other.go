//go:build !windows

package main

func getWindowsConnections() []Connection {
	return getMockConnections()
}
