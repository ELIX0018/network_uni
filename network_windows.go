//go:build windows

package main

import (
	"encoding/binary"
	"fmt"
	"net"
	"strings"
	"syscall"
	"unsafe"
)

var (
	modIphlpapi              = syscall.NewLazyDLL("iphlpapi.dll")
	modKernel32              = syscall.NewLazyDLL("kernel32.dll")
	modPsapi                 = syscall.NewLazyDLL("psapi.dll")
	procGetExtendedTcpTable  = modIphlpapi.NewProc("GetExtendedTcpTable")
	procGetExtendedUdpTable  = modIphlpapi.NewProc("GetExtendedUdpTable")
	procOpenProcess          = modKernel32.NewProc("OpenProcess")
	procCloseHandle          = modKernel32.NewProc("CloseHandle")
	procGetModuleBaseName    = modPsapi.NewProc("GetModuleBaseNameW")
)

const (
	TCP_TABLE_OWNER_PID_ALL = 5
	UDP_TABLE_OWNER_PID     = 1
	AF_INET                 = 2
	PROCESS_QUERY_INFORMATION = 0x0400
	PROCESS_VM_READ           = 0x0010
)

const (
	MIB_TCP_STATE_CLOSED     = 1
	MIB_TCP_STATE_LISTEN     = 2
	MIB_TCP_STATE_SYN_SENT   = 3
	MIB_TCP_STATE_SYN_RCVD   = 4
	MIB_TCP_STATE_ESTAB      = 5
	MIB_TCP_STATE_FIN_WAIT1  = 6
	MIB_TCP_STATE_FIN_WAIT2  = 7
	MIB_TCP_STATE_CLOSE_WAIT = 8
	MIB_TCP_STATE_CLOSING    = 9
	MIB_TCP_STATE_LAST_ACK   = 10
	MIB_TCP_STATE_TIME_WAIT  = 11
	MIB_TCP_STATE_DELETE_TCB = 12
)

type MIB_TCPROW_OWNER_PID struct {
	DwState      uint32
	DwLocalAddr  uint32
	DwLocalPort  uint32
	DwRemoteAddr uint32
	DwRemotePort uint32
	DwOwningPid  uint32
}

type MIB_UDPROW_OWNER_PID struct {
	DwLocalAddr uint32
	DwLocalPort uint32
	DwOwningPid uint32
}

var processNameCache = make(map[uint32]string)

func tcpStateToString(state uint32) string {
	switch state {
	case MIB_TCP_STATE_CLOSED:
		return "CLOSED"
	case MIB_TCP_STATE_LISTEN:
		return "LISTEN"
	case MIB_TCP_STATE_SYN_SENT:
		return "SYN_SENT"
	case MIB_TCP_STATE_SYN_RCVD:
		return "SYN_RCVD"
	case MIB_TCP_STATE_ESTAB:
		return "ESTABLISHED"
	case MIB_TCP_STATE_FIN_WAIT1:
		return "FIN_WAIT_1"
	case MIB_TCP_STATE_FIN_WAIT2:
		return "FIN_WAIT_2"
	case MIB_TCP_STATE_CLOSE_WAIT:
		return "CLOSE_WAIT"
	case MIB_TCP_STATE_CLOSING:
		return "CLOSING"
	case MIB_TCP_STATE_LAST_ACK:
		return "LAST_ACK"
	case MIB_TCP_STATE_TIME_WAIT:
		return "TIME_WAIT"
	case MIB_TCP_STATE_DELETE_TCB:
		return "DELETE_TCB"
	default:
		return "UNKNOWN"
	}
}

func uint32ToIP(addr uint32) string {
	b := make([]byte, 4)
	binary.LittleEndian.PutUint32(b, addr)
	return net.IPv4(b[0], b[1], b[2], b[3]).String()
}

func networkToPort(port uint32) uint16 {
	return uint16((port >> 8) | ((port & 0xFF) << 8))
}

func getProcessName(pid uint32) string {
	if pid == 0 {
		return "System Idle"
	}
	if pid == 4 {
		return "System"
	}
	if name, ok := processNameCache[pid]; ok {
		return name
	}

	handle, _, _ := procOpenProcess.Call(
		uintptr(PROCESS_QUERY_INFORMATION|PROCESS_VM_READ),
		0,
		uintptr(pid),
	)
	if handle == 0 {
		return fmt.Sprintf("PID:%d", pid)
	}
	defer procCloseHandle.Call(handle)

	buf := make([]uint16, 260)
	ret, _, _ := procGetModuleBaseName.Call(
		handle,
		0,
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
	)
	if ret == 0 {
		return fmt.Sprintf("PID:%d", pid)
	}

	name := syscall.UTF16ToString(buf[:ret])
	processNameCache[pid] = name
	return name
}

func determineDirection(localAddr string, localPort uint16, remoteAddr string, state string) string {
	if state == "LISTEN" {
		return "inbound"
	}
	if remoteAddr == "0.0.0.0" {
		return "inbound"
	}
	if localPort < 1024 || localPort == 3306 || localPort == 5432 || localPort == 8080 || localPort == 8443 {
		return "inbound"
	}
	if localPort >= 49152 {
		return "outbound"
	}
	if strings.HasPrefix(localAddr, "127.") || strings.HasPrefix(remoteAddr, "127.") {
		return "outbound"
	}
	return "outbound"
}

func getWindowsConnections() []Connection {
	var connections []Connection

	// Get TCP table
	tcpConns := getTCPConnections()
	connections = append(connections, tcpConns...)

	// Get UDP table
	udpConns := getUDPConnections()
	connections = append(connections, udpConns...)

	// Clear process name cache periodically (every collect keeps it fresh enough)
	if len(processNameCache) > 1000 {
		processNameCache = make(map[uint32]string)
	}

	return connections
}

func getTCPConnections() []Connection {
	var size uint32
	procGetExtendedTcpTable.Call(0, uintptr(unsafe.Pointer(&size)), 1, AF_INET, TCP_TABLE_OWNER_PID_ALL, 0)

	if size == 0 {
		return nil
	}

	buf := make([]byte, size)
	ret, _, _ := procGetExtendedTcpTable.Call(
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&size)),
		1,
		AF_INET,
		TCP_TABLE_OWNER_PID_ALL,
		0,
	)
	if ret != 0 {
		return nil
	}

	numEntries := binary.LittleEndian.Uint32(buf[:4])
	var connections []Connection

	rowSize := unsafe.Sizeof(MIB_TCPROW_OWNER_PID{})
	for i := uint32(0); i < numEntries; i++ {
		offset := 4 + uintptr(i)*rowSize
		if offset+rowSize > uintptr(len(buf)) {
			break
		}

		row := (*MIB_TCPROW_OWNER_PID)(unsafe.Pointer(&buf[offset]))

		localAddr := uint32ToIP(row.DwLocalAddr)
		localPort := networkToPort(row.DwLocalPort)
		remoteAddr := uint32ToIP(row.DwRemoteAddr)
		remotePort := networkToPort(row.DwRemotePort)
		state := tcpStateToString(row.DwState)
		processName := getProcessName(row.DwOwningPid)

		// Skip loopback LISTEN entries to reduce noise
		if state == "LISTEN" && localAddr == "127.0.0.1" {
			continue
		}
		// Skip CLOSED
		if state == "CLOSED" {
			continue
		}

		direction := determineDirection(localAddr, localPort, remoteAddr, state)

		connections = append(connections, Connection{
			Protocol:    "TCP",
			LocalAddr:   localAddr,
			LocalPort:   localPort,
			RemoteAddr:  remoteAddr,
			RemotePort:  remotePort,
			State:       state,
			PID:         row.DwOwningPid,
			ProcessName: processName,
			Direction:   direction,
		})
	}

	return connections
}

func getUDPConnections() []Connection {
	var size uint32
	procGetExtendedUdpTable.Call(0, uintptr(unsafe.Pointer(&size)), 1, AF_INET, UDP_TABLE_OWNER_PID, 0)

	if size == 0 {
		return nil
	}

	buf := make([]byte, size)
	ret, _, _ := procGetExtendedUdpTable.Call(
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&size)),
		1,
		AF_INET,
		UDP_TABLE_OWNER_PID,
		0,
	)
	if ret != 0 {
		return nil
	}

	numEntries := binary.LittleEndian.Uint32(buf[:4])
	var connections []Connection

	rowSize := unsafe.Sizeof(MIB_UDPROW_OWNER_PID{})
	for i := uint32(0); i < numEntries; i++ {
		offset := 4 + uintptr(i)*rowSize
		if offset+rowSize > uintptr(len(buf)) {
			break
		}

		row := (*MIB_UDPROW_OWNER_PID)(unsafe.Pointer(&buf[offset]))

		localAddr := uint32ToIP(row.DwLocalAddr)
		localPort := networkToPort(row.DwLocalPort)
		processName := getProcessName(row.DwOwningPid)

		if localAddr == "127.0.0.1" {
			continue
		}

		connections = append(connections, Connection{
			Protocol:    "UDP",
			LocalAddr:   localAddr,
			LocalPort:   localPort,
			RemoteAddr:  "*",
			RemotePort:  0,
			State:       "ACTIVE",
			PID:         row.DwOwningPid,
			ProcessName: processName,
			Direction:   "inbound",
		})
	}

	return connections
}
