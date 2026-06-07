package main

import (
	"crypto/sha1"
	"embed"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os/exec"
	"runtime"
	"sync"
	"time"
)

//go:embed frontend
var frontendFS embed.FS

type Connection struct {
	Protocol    string `json:"protocol"`
	LocalAddr   string `json:"localAddr"`
	LocalPort   uint16 `json:"localPort"`
	RemoteAddr  string `json:"remoteAddr"`
	RemotePort  uint16 `json:"remotePort"`
	State       string `json:"state"`
	PID         uint32 `json:"pid"`
	ProcessName string `json:"processName"`
	Direction   string `json:"direction"`
}

type Snapshot struct {
	Timestamp   int64        `json:"timestamp"`
	Connections []Connection `json:"connections"`
}

type HistoryStore struct {
	mu        sync.RWMutex
	snapshots []Snapshot
	maxSize   int
}

func NewHistoryStore(maxSize int) *HistoryStore {
	return &HistoryStore{
		snapshots: make([]Snapshot, 0, maxSize),
		maxSize:   maxSize,
	}
}

func (h *HistoryStore) Add(s Snapshot) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.snapshots) >= h.maxSize {
		h.snapshots = h.snapshots[1:]
	}
	h.snapshots = append(h.snapshots, s)
}

func (h *HistoryStore) GetAll() []Snapshot {
	h.mu.RLock()
	defer h.mu.RUnlock()
	result := make([]Snapshot, len(h.snapshots))
	copy(result, h.snapshots)
	return result
}

func (h *HistoryStore) GetLatest() *Snapshot {
	h.mu.RLock()
	defer h.mu.RUnlock()
	if len(h.snapshots) == 0 {
		return nil
	}
	s := h.snapshots[len(h.snapshots)-1]
	return &s
}

type WSClient struct {
	conn net.Conn
	mu   sync.Mutex
}

var (
	history   = NewHistoryStore(600)
	clients   = make(map[*WSClient]bool)
	clientsMu sync.Mutex
)

func main() {
	go collectLoop()

	frontendContent, _ := fs.Sub(frontendFS, "frontend")
	fileServer := http.FileServer(http.FS(frontendContent))

	http.Handle("/", fileServer)
	http.HandleFunc("/api/connections", handleConnections)
	http.HandleFunc("/api/history", handleHistory)
	http.HandleFunc("/ws", handleWebSocket)

	port := 9900
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	fmt.Printf("\n")
	fmt.Printf("  ╔══════════════════════════════════════╗\n")
	fmt.Printf("  ║       NetStar - Network Viewer       ║\n")
	fmt.Printf("  ╠══════════════════════════════════════╣\n")
	fmt.Printf("  ║  Running at: http://%-16s ║\n", addr)
	fmt.Printf("  ║  Press Ctrl+C to stop                ║\n")
	fmt.Printf("  ╚══════════════════════════════════════╝\n")
	fmt.Printf("\n")

	if runtime.GOOS == "windows" {
		go func() {
			time.Sleep(500 * time.Millisecond)
			exec.Command("cmd", "/c", "start", fmt.Sprintf("http://%s", addr)).Start()
		}()
	}

	log.Fatal(http.ListenAndServe(addr, nil))
}

func collectLoop() {
	collect()
	ticker := time.NewTicker(3 * time.Second)
	defer ticker.Stop()
	for range ticker.C {
		collect()
	}
}

func collect() {
	connections := getConnections()
	snapshot := Snapshot{
		Timestamp:   time.Now().UnixMilli(),
		Connections: connections,
	}
	history.Add(snapshot)
	broadcast(snapshot)
}

func broadcast(s Snapshot) {
	data, err := json.Marshal(s)
	if err != nil {
		return
	}
	clientsMu.Lock()
	defer clientsMu.Unlock()
	for client := range clients {
		err := wsWrite(client, data)
		if err != nil {
			client.conn.Close()
			delete(clients, client)
		}
	}
}

func handleConnections(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	latest := history.GetLatest()
	if latest == nil {
		json.NewEncoder(w).Encode(Snapshot{Timestamp: time.Now().UnixMilli(), Connections: []Connection{}})
		return
	}
	json.NewEncoder(w).Encode(latest)
}

func handleHistory(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(history.GetAll())
}

// Minimal WebSocket implementation (RFC 6455) - no external dependencies
func handleWebSocket(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Upgrade") != "websocket" {
		http.Error(w, "Not a websocket request", http.StatusBadRequest)
		return
	}

	key := r.Header.Get("Sec-WebSocket-Key")
	if key == "" {
		http.Error(w, "Missing Sec-WebSocket-Key", http.StatusBadRequest)
		return
	}

	acceptKey := computeAcceptKey(key)

	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "Server doesn't support hijacking", http.StatusInternalServerError)
		return
	}

	conn, bufrw, err := hj.Hijack()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	response := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + acceptKey + "\r\n\r\n"
	bufrw.WriteString(response)
	bufrw.Flush()

	client := &WSClient{conn: conn}
	clientsMu.Lock()
	clients[client] = true
	clientsMu.Unlock()

	// Send latest snapshot
	latest := history.GetLatest()
	if latest != nil {
		data, _ := json.Marshal(latest)
		wsWrite(client, data)
	}

	// Read loop (just to detect disconnect)
	go func() {
		buf := make([]byte, 1024)
		for {
			conn.SetReadDeadline(time.Now().Add(60 * time.Second))
			_, err := conn.Read(buf)
			if err != nil {
				clientsMu.Lock()
				delete(clients, client)
				clientsMu.Unlock()
				conn.Close()
				return
			}
		}
	}()
}

func computeAcceptKey(key string) string {
	const magic = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	h := sha1.New()
	h.Write([]byte(key + magic))
	return base64.StdEncoding.EncodeToString(h.Sum(nil))
}

func wsWrite(client *WSClient, data []byte) error {
	client.mu.Lock()
	defer client.mu.Unlock()

	frame := make([]byte, 0, 10+len(data))
	frame = append(frame, 0x81) // FIN + text frame

	if len(data) < 126 {
		frame = append(frame, byte(len(data)))
	} else if len(data) < 65536 {
		frame = append(frame, 126)
		buf := make([]byte, 2)
		binary.BigEndian.PutUint16(buf, uint16(len(data)))
		frame = append(frame, buf...)
	} else {
		frame = append(frame, 127)
		buf := make([]byte, 8)
		binary.BigEndian.PutUint64(buf, uint64(len(data)))
		frame = append(frame, buf...)
	}

	frame = append(frame, data...)

	client.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_, err := client.conn.Write(frame)
	return err
}

func getConnections() []Connection {
	if runtime.GOOS == "windows" {
		return getWindowsConnections()
	}
	return getMockConnections()
}

func getMockConnections() []Connection {
	states := []string{"ESTABLISHED", "TIME_WAIT", "CLOSE_WAIT", "LISTEN", "SYN_SENT", "FIN_WAIT_1"}
	processes := []string{"chrome.exe", "firefox.exe", "code.exe", "svchost.exe", "explorer.exe", "spotify.exe", "node.exe", "docker.exe"}
	directions := []string{"outbound", "inbound"}

	var conns []Connection
	localIP := getLocalIP()
	now := time.Now().Unix()

	count := 12 + int(now/3)%8

	for i := 0; i < count; i++ {
		seed := int(now/3)*7 + i*31
		remotePort := uint16(80 + (seed*13)%9920)
		localPort := uint16(49152 + (seed*17)%16383)
		stateIdx := (i + int(now/9)) % len(states)
		procIdx := (seed * 5) % len(processes)
		dirIdx := i % len(directions)
		remoteIP := fmt.Sprintf("%d.%d.%d.%d", 10+(seed*3)%240, (seed*7)%256, (seed*11)%256, 1+(seed*13)%254)

		conns = append(conns, Connection{
			Protocol:    "TCP",
			LocalAddr:   localIP,
			LocalPort:   localPort,
			RemoteAddr:  remoteIP,
			RemotePort:  remotePort,
			State:       states[stateIdx],
			PID:         uint32(1000 + i*100),
			ProcessName: processes[procIdx],
			Direction:   directions[dirIdx],
		})
	}
	return conns
}

func getLocalIP() string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return "127.0.0.1"
	}
	for _, addr := range addrs {
		if ipnet, ok := addr.(*net.IPNet); ok && !ipnet.IP.IsLoopback() && ipnet.IP.To4() != nil {
			return ipnet.IP.String()
		}
	}
	return "127.0.0.1"
}

// Suppress unused import warning for io
var _ = io.Discard
