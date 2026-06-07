(function() {
    'use strict';

    // ─── Persistent Node Map ───
    // Nodes survive across data updates; they fade in/out instead of being recreated
    const nodeMap = new Map();
    const FADE_IN_MS = 600;
    const FADE_OUT_MS = 1200;

    function connKey(c) {
        return c.protocol + ':' + c.localPort + ':' + c.remoteAddr + ':' + c.remotePort;
    }

    function mergeConnections(incoming) {
        const now = performance.now();
        const activeKeys = new Set();

        for (const conn of incoming) {
            const key = connKey(conn);
            activeKeys.add(key);

            if (nodeMap.has(key)) {
                const node = nodeMap.get(key);
                // Update state/process in place — node keeps its orbital position
                node.conn = conn;
                node.targetAlpha = 1;
                if (node.dying) {
                    node.dying = false;
                    node.birthTime = now - FADE_IN_MS;
                }
            } else {
                nodeMap.set(key, {
                    conn: conn,
                    birthTime: now,
                    dying: false,
                    deathTime: 0,
                    targetAlpha: 1,
                    currentAlpha: 0
                });
            }
        }

        // Mark removed connections as dying
        for (const [key, node] of nodeMap) {
            if (!activeKeys.has(key) && !node.dying) {
                node.dying = true;
                node.deathTime = now;
                node.targetAlpha = 0;
            }
        }

        // Purge fully faded nodes
        for (const [key, node] of nodeMap) {
            if (node.dying && (now - node.deathTime) > FADE_OUT_MS) {
                nodeMap.delete(key);
            }
        }
    }

    function getVisibleNodes() {
        const now = performance.now();
        const result = [];
        for (const [, node] of nodeMap) {
            let alpha;
            if (node.dying) {
                alpha = 1 - Math.min(1, (now - node.deathTime) / FADE_OUT_MS);
            } else {
                alpha = Math.min(1, (now - node.birthTime) / FADE_IN_MS);
            }
            node.currentAlpha = alpha;
            if (alpha > 0.01) {
                result.push(node);
            }
        }
        return result;
    }

    // ─── State ───
    const state = {
        latestConnections: [],  // raw latest connections for stats
        history: [],
        paused: false,
        historyMode: false,
        historyIndex: -1,
        playSpeed: 1,
        playing: false,
        playTimer: null,
        hoveredNode: null,
        mouseX: 0,
        mouseY: 0,
        // Orbit animation: accumulated angle offset (radians), NOT wall-clock time
        orbitAngle: 0,
        lastFrameTime: 0,
        // Orbit speed: radians per second. Default = very slow (~3° per second)
        orbitRadPerSec: 0.05,
        stars: [],
        ws: null
    };

    // ─── Color map ───
    const stateColors = {
        'ESTABLISHED': { r: 0, g: 212, b: 255, a: 0.9 },
        'TIME_WAIT':   { r: 255, g: 170, b: 0, a: 0.6 },
        'CLOSE_WAIT':  { r: 255, g: 68, b: 102, a: 0.7 },
        'LISTEN':      { r: 0, g: 255, b: 136, a: 0.8 },
        'SYN_SENT':    { r: 255, g: 221, b: 0, a: 0.7 },
        'SYN_RCVD':    { r: 255, g: 221, b: 0, a: 0.7 },
        'FIN_WAIT_1':  { r: 170, g: 102, b: 255, a: 0.7 },
        'FIN_WAIT_2':  { r: 170, g: 102, b: 255, a: 0.6 },
        'CLOSING':     { r: 255, g: 68, b: 102, a: 0.5 },
        'LAST_ACK':    { r: 255, g: 68, b: 102, a: 0.5 },
        'ACTIVE':      { r: 100, g: 200, b: 255, a: 0.7 },
        'UNKNOWN':     { r: 128, g: 128, b: 128, a: 0.4 }
    };

    // ─── Canvas ───
    const canvas = document.getElementById('starmap');
    const ctx = canvas.getContext('2d');
    let width, height, centerX, centerY;
    let needsResize = true;

    function resize() {
        const dpr = window.devicePixelRatio || 1;
        width = window.innerWidth;
        height = window.innerHeight;
        canvas.width = width * dpr;
        canvas.height = height * dpr;
        canvas.style.width = width + 'px';
        canvas.style.height = height + 'px';
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        centerX = width / 2;
        centerY = height / 2;
        needsResize = false;
    }

    function generateStars() {
        state.stars = [];
        for (let i = 0; i < 200; i++) {
            state.stars.push({
                x: Math.random() * 2000 - 200,
                y: Math.random() * 1400 - 200,
                size: Math.random() * 1.5 + 0.3,
                alpha: Math.random() * 0.6 + 0.2,
                twinkleSpeed: Math.random() * 0.02 + 0.005
            });
        }
    }

    // ─── Orbit math ───
    function getOrbitRadius(port) {
        const minRadius = 80;
        const maxRadius = Math.min(width, height) * 0.4;
        const normalized = Math.log(port + 1) / Math.log(65536);
        return minRadius + normalized * (maxRadius - minRadius);
    }

    function hashCode(str) {
        let hash = 0;
        for (let i = 0; i < str.length; i++) {
            hash = ((hash << 5) - hash) + str.charCodeAt(i);
            hash = hash & hash;
        }
        return Math.abs(hash);
    }

    function getAngle(conn) {
        const seed = hashCode(conn.remoteAddr + ':' + conn.remotePort + ':' + conn.localPort);
        const baseAngle = (seed % 3600) / 3600 * Math.PI * 2;
        // Each node has a slightly different multiplier (0.7 – 1.3x) for visual variety
        const speedMult = 0.7 + (seed % 600) / 1000;
        const direction = conn.direction === 'outbound' ? 1 : -1;
        return baseAngle + state.orbitAngle * speedMult * direction;
    }

    function getColor(stateName) {
        return stateColors[stateName] || stateColors['UNKNOWN'];
    }

    // ─── Drawing ───
    function drawBackground() {
        const gradient = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, Math.max(width, height) * 0.7);
        gradient.addColorStop(0, '#0f1628');
        gradient.addColorStop(0.5, '#0a0e1a');
        gradient.addColorStop(1, '#050810');
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, width, height);
    }

    function drawStars(timestamp) {
        for (const star of state.stars) {
            const alpha = star.alpha * (0.7 + 0.3 * Math.sin(timestamp * star.twinkleSpeed));
            ctx.beginPath();
            ctx.arc(star.x, star.y, star.size, 0, Math.PI * 2);
            ctx.fillStyle = `rgba(200, 220, 255, ${alpha})`;
            ctx.fill();
        }
    }

    function drawCentralStar() {
        const gradient = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, 50);
        gradient.addColorStop(0, 'rgba(0, 212, 255, 0.4)');
        gradient.addColorStop(0.4, 'rgba(0, 212, 255, 0.1)');
        gradient.addColorStop(1, 'rgba(0, 212, 255, 0)');
        ctx.beginPath();
        ctx.arc(centerX, centerY, 50, 0, Math.PI * 2);
        ctx.fillStyle = gradient;
        ctx.fill();

        const coreGrad = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, 18);
        coreGrad.addColorStop(0, '#ffffff');
        coreGrad.addColorStop(0.3, '#80eeff');
        coreGrad.addColorStop(0.7, '#00d4ff');
        coreGrad.addColorStop(1, '#0088aa');
        ctx.beginPath();
        ctx.arc(centerX, centerY, 18, 0, Math.PI * 2);
        ctx.fillStyle = coreGrad;
        ctx.fill();

        ctx.save();
        ctx.globalAlpha = 0.3;
        ctx.strokeStyle = '#00d4ff';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(centerX - 35, centerY);
        ctx.lineTo(centerX + 35, centerY);
        ctx.moveTo(centerX, centerY - 35);
        ctx.lineTo(centerX, centerY + 35);
        ctx.stroke();
        ctx.restore();

        ctx.font = '10px -apple-system, system-ui, sans-serif';
        ctx.fillStyle = 'rgba(0, 212, 255, 0.7)';
        ctx.textAlign = 'center';
        ctx.fillText('LOCAL', centerX, centerY + 32);
    }

    function drawOrbits(nodes) {
        const drawn = new Set();
        for (const node of nodes) {
            const conn = node.conn;
            const port = conn.direction === 'outbound' ? conn.remotePort : conn.localPort;
            const radius = getOrbitRadius(port);
            const key = Math.round(radius / 4);
            if (!drawn.has(key)) {
                drawn.add(key);
                ctx.beginPath();
                ctx.arc(centerX, centerY, radius, 0, Math.PI * 2);
                ctx.strokeStyle = 'rgba(50, 70, 100, 0.12)';
                ctx.lineWidth = 0.5;
                ctx.stroke();
            }
        }
    }

    function drawNodes(nodes) {
        const positions = [];

        for (const node of nodes) {
            const conn = node.conn;
            const port = conn.direction === 'outbound' ? conn.remotePort : conn.localPort;
            const radius = getOrbitRadius(port);
            const angle = getAngle(conn);
            const x = centerX + Math.cos(angle) * radius;
            const y = centerY + Math.sin(angle) * radius;
            const color = getColor(conn.state);
            const alpha = node.currentAlpha;

            // Connection line
            ctx.beginPath();
            ctx.moveTo(centerX, centerY);
            ctx.lineTo(x, y);
            ctx.strokeStyle = `rgba(${color.r}, ${color.g}, ${color.b}, ${color.a * 0.1 * alpha})`;
            ctx.lineWidth = 0.5;
            ctx.stroke();

            // Planet glow
            const glowSize = conn.state === 'ESTABLISHED' ? 12 : 8;
            const glow = ctx.createRadialGradient(x, y, 0, x, y, glowSize);
            glow.addColorStop(0, `rgba(${color.r}, ${color.g}, ${color.b}, ${color.a * 0.5 * alpha})`);
            glow.addColorStop(1, `rgba(${color.r}, ${color.g}, ${color.b}, 0)`);
            ctx.beginPath();
            ctx.arc(x, y, glowSize, 0, Math.PI * 2);
            ctx.fillStyle = glow;
            ctx.fill();

            // Planet core
            const planetSize = conn.state === 'ESTABLISHED' ? 4.5 : 3;
            ctx.beginPath();
            ctx.arc(x, y, planetSize, 0, Math.PI * 2);
            ctx.fillStyle = `rgba(${color.r}, ${color.g}, ${color.b}, ${color.a * alpha})`;
            ctx.fill();

            // Orbit trail
            const trailLen = conn.direction === 'outbound' ? -0.15 : 0.15;
            ctx.beginPath();
            ctx.arc(centerX, centerY, radius, angle + trailLen, angle);
            ctx.strokeStyle = `rgba(${color.r}, ${color.g}, ${color.b}, ${color.a * 0.25 * alpha})`;
            ctx.lineWidth = 1.5;
            ctx.stroke();

            positions.push({ x, y, node, hitRadius: planetSize + 10 });
        }

        return positions;
    }

    function drawHoverEffect(positions) {
        if (!state.hoveredNode) return;
        for (const pos of positions) {
            if (pos.node === state.hoveredNode) {
                const color = getColor(pos.node.conn.state);
                ctx.beginPath();
                ctx.arc(pos.x, pos.y, 18, 0, Math.PI * 2);
                ctx.strokeStyle = `rgba(${color.r}, ${color.g}, ${color.b}, 0.8)`;
                ctx.lineWidth = 1.5;
                ctx.setLineDash([3, 3]);
                ctx.stroke();
                ctx.setLineDash([]);
                ctx.beginPath();
                ctx.moveTo(centerX, centerY);
                ctx.lineTo(pos.x, pos.y);
                ctx.strokeStyle = `rgba(${color.r}, ${color.g}, ${color.b}, 0.5)`;
                ctx.lineWidth = 1.5;
                ctx.stroke();
                break;
            }
        }
    }

    // ─── Render loop ───
    let positions = [];

    function render(timestamp) {
        // Advance orbit angle only when NOT paused
        if (!state.paused) {
            const deltaSec = (timestamp - state.lastFrameTime) / 1000;
            // Clamp delta to avoid jumps on tab switch
            const clampedDelta = Math.min(deltaSec, 0.1);
            state.orbitAngle += state.orbitRadPerSec * clampedDelta;
        }
        state.lastFrameTime = timestamp;

        if (needsResize) resize();

        drawBackground();
        drawStars(timestamp);
        drawCentralStar();

        const nodes = getVisibleNodes();
        drawOrbits(nodes);
        positions = drawNodes(nodes);
        drawHoverEffect(positions);

        requestAnimationFrame(render);
    }

    // ─── Hit detection ───
    function findNode(mx, my) {
        for (let i = positions.length - 1; i >= 0; i--) {
            const pos = positions[i];
            const dx = mx - pos.x;
            const dy = my - pos.y;
            if (dx * dx + dy * dy < pos.hitRadius * pos.hitRadius) {
                return pos.node;
            }
        }
        return null;
    }

    // ─── Tooltip ───
    const tooltip = document.getElementById('tooltip');
    const tipProcess = document.getElementById('tip-process');
    const tipLocal = document.getElementById('tip-local');
    const tipRemote = document.getElementById('tip-remote');
    const tipProto = document.getElementById('tip-proto');
    const tipState = document.getElementById('tip-state');
    const tipDir = document.getElementById('tip-dir');

    function showTooltip(conn, x, y) {
        tipProcess.textContent = conn.processName || 'Unknown';
        tipLocal.textContent = conn.localAddr + ':' + conn.localPort;
        tipRemote.textContent = conn.remoteAddr === '*' ? '*' : (conn.remoteAddr + ':' + conn.remotePort);
        tipProto.textContent = conn.protocol;
        tipState.textContent = conn.state;
        tipDir.textContent = conn.direction === 'outbound' ? '↗ Outbound' : '↙ Inbound';

        let left = x + 16;
        let top = y - 10;
        if (left + 240 > width) left = x - 240;
        if (top + 160 > height) top = y - 160;
        if (top < 10) top = 10;

        tooltip.style.left = left + 'px';
        tooltip.style.top = top + 'px';
        tooltip.style.display = 'block';
    }

    function hideTooltip() {
        tooltip.style.display = 'none';
    }

    canvas.addEventListener('mousemove', (e) => {
        state.mouseX = e.clientX;
        state.mouseY = e.clientY;
        const node = findNode(e.clientX, e.clientY);
        if (node) {
            state.hoveredNode = node;
            showTooltip(node.conn, e.clientX, e.clientY);
            canvas.style.cursor = 'pointer';
        } else {
            state.hoveredNode = null;
            hideTooltip();
            canvas.style.cursor = 'default';
        }
    });

    canvas.addEventListener('mouseleave', () => {
        state.hoveredNode = null;
        hideTooltip();
    });

    // ─── Stats (always updates DOM directly) ───
    function updateStats(connections) {
        const conns = Array.isArray(connections) ? connections : [];
        document.getElementById('conn-count').textContent = conns.length;
        document.getElementById('in-count').textContent = conns.filter(c => c.direction === 'inbound').length;
        document.getElementById('out-count').textContent = conns.filter(c => c.direction === 'outbound').length;
        const procs = new Set();
        for (const c of conns) { if (c.processName) procs.add(c.processName); }
        document.getElementById('proc-count').textContent = procs.size;
    }

    // ─── Data application ───
    function applyLiveData(connections) {
        state.latestConnections = connections;
        mergeConnections(connections);
        updateStats(connections);
    }

    function applyHistorySnapshot(snapshot) {
        const connections = (snapshot && Array.isArray(snapshot.connections)) ? snapshot.connections : [];
        mergeConnections(connections);
        updateStats(connections);
    }

    // ─── Controls ───
    const btnPause = document.getElementById('btn-pause');
    const btnHistory = document.getElementById('btn-history');
    const orbitSlider = document.getElementById('orbit-speed-slider');
    const orbitSpeedValue = document.getElementById('orbit-speed-value');

    // Orbit speed slider: value 1-100 maps to 0.01x – 1.0x (radians/sec = value/100 * 0.25)
    orbitSlider.addEventListener('input', () => {
        const val = parseInt(orbitSlider.value);
        state.orbitRadPerSec = (val / 100) * 0.25;
        orbitSpeedValue.textContent = (val / 100).toFixed(2) + 'x';
    });

    btnPause.addEventListener('click', () => {
        state.paused = !state.paused;
        btnPause.classList.toggle('active', state.paused);
        btnPause.innerHTML = state.paused
            ? '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><polygon points="4,2 14,8 4,14"/></svg>'
            : '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><rect x="3" y="2" width="4" height="12" rx="1"/><rect x="9" y="2" width="4" height="12" rx="1"/></svg>';
    });

    btnHistory.addEventListener('click', () => {
        state.historyMode = !state.historyMode;
        btnHistory.classList.toggle('active', state.historyMode);
        document.getElementById('timeline-container').style.display = state.historyMode ? 'block' : 'none';
        if (state.historyMode) {
            loadHistory();
        } else {
            exitHistoryMode();
        }
    });

    function exitHistoryMode() {
        stopPlayback();
        state.playing = false;
        btnPlay.textContent = '▶';
        state.historyMode = false;
        btnHistory.classList.remove('active');
        document.getElementById('timeline-container').style.display = 'none';
        // Restore live data immediately
        if (state.latestConnections.length > 0) {
            mergeConnections(state.latestConnections);
            updateStats(state.latestConnections);
        }
    }

    // ─── Timeline ───
    const slider = document.getElementById('timeline-slider');
    const timeStart = document.getElementById('time-start');
    const timeCurrent = document.getElementById('time-current');
    const timeEnd = document.getElementById('time-end');
    const speedLabel = document.getElementById('speed-label');
    const btnPlay = document.getElementById('btn-play');
    const btnRewind = document.getElementById('btn-rewind');
    const btnForward = document.getElementById('btn-forward');
    const btnCloseHistory = document.getElementById('btn-close-history');

    slider.addEventListener('input', () => {
        if (!state.history.length) return;
        const idx = parseInt(slider.value);
        if (idx >= 0 && idx < state.history.length) {
            state.historyIndex = idx;
            applyHistorySnapshot(state.history[idx]);
            updateTimeLabels();
        }
    });

    btnPlay.addEventListener('click', () => {
        if (!state.history.length) return;
        state.playing = !state.playing;
        btnPlay.textContent = state.playing ? '⏸' : '▶';
        if (state.playing) startPlayback();
        else stopPlayback();
    });

    btnRewind.addEventListener('click', () => {
        if (state.playSpeed > -4) {
            state.playSpeed = state.playSpeed <= 0 ? state.playSpeed - 1 : -1;
            updateSpeedLabel();
            if (state.playing) { stopPlayback(); startPlayback(); }
        }
    });

    btnForward.addEventListener('click', () => {
        if (state.playSpeed < 4) {
            state.playSpeed = state.playSpeed >= 0 ? state.playSpeed + 1 : 1;
            updateSpeedLabel();
            if (state.playing) { stopPlayback(); startPlayback(); }
        }
    });

    btnCloseHistory.addEventListener('click', () => {
        exitHistoryMode();
    });

    function updateSpeedLabel() {
        const s = state.playSpeed;
        speedLabel.textContent = s < 0 ? (Math.abs(s) + 'x ◀') : (s + 'x ▶');
    }

    function startPlayback() {
        if (state.playTimer) clearInterval(state.playTimer);
        const interval = Math.max(80, 800 / Math.abs(state.playSpeed || 1));
        state.playTimer = setInterval(() => {
            const step = state.playSpeed > 0 ? 1 : -1;
            const next = state.historyIndex + step;
            if (next >= 0 && next < state.history.length) {
                state.historyIndex = next;
                slider.value = next;
                applyHistorySnapshot(state.history[next]);
                updateTimeLabels();
            } else {
                stopPlayback();
                state.playing = false;
                btnPlay.textContent = '▶';
            }
        }, interval);
    }

    function stopPlayback() {
        if (state.playTimer) {
            clearInterval(state.playTimer);
            state.playTimer = null;
        }
    }

    function updateTimeLabels() {
        if (!state.history.length) return;
        timeStart.textContent = formatTime(state.history[0].timestamp);
        timeEnd.textContent = formatTime(state.history[state.history.length - 1].timestamp);
        if (state.historyIndex >= 0 && state.historyIndex < state.history.length) {
            timeCurrent.textContent = formatTime(state.history[state.historyIndex].timestamp);
        }
    }

    function formatTime(ts) {
        const d = new Date(ts);
        return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    async function loadHistory() {
        try {
            const resp = await fetch('/api/history');
            const data = await resp.json();
            state.history = Array.isArray(data) ? data : [];
            if (state.history.length > 0) {
                slider.min = 0;
                slider.max = state.history.length - 1;
                state.historyIndex = state.history.length - 1;
                slider.value = state.historyIndex;
                applyHistorySnapshot(state.history[state.historyIndex]);
                updateTimeLabels();
            }
        } catch(e) {
            console.error('Failed to load history:', e);
        }
    }

    // ─── WebSocket ───
    function connectWS() {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(proto + '//' + location.host + '/ws');

        ws.onmessage = (e) => {
            try {
                const snapshot = JSON.parse(e.data);
                const connections = Array.isArray(snapshot.connections) ? snapshot.connections : [];
                // Always store latest for when we exit history/pause
                state.latestConnections = connections;
                // Only apply visually if not paused and not in history
                if (!state.paused && !state.historyMode) {
                    mergeConnections(connections);
                    updateStats(connections);
                }
            } catch(err) {
                console.error('WS parse error:', err);
            }
        };

        ws.onclose = () => {
            state.ws = null;
            setTimeout(connectWS, 2000);
        };
        ws.onerror = () => { ws.close(); };
        state.ws = ws;
    }

    // Fallback polling
    async function pollConnections() {
        try {
            const resp = await fetch('/api/connections');
            const data = await resp.json();
            const connections = Array.isArray(data.connections) ? data.connections : [];
            state.latestConnections = connections;
            if (!state.paused && !state.historyMode) {
                mergeConnections(connections);
                updateStats(connections);
            }
        } catch(e) {}
    }

    // ─── Init ───
    function init() {
        resize();
        generateStars();
        connectWS();

        // Set initial orbit speed from slider default (20 → 0.2x)
        state.orbitRadPerSec = (parseInt(orbitSlider.value) / 100) * 0.25;

        setInterval(() => {
            if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
                pollConnections();
            }
        }, 3000);

        state.lastFrameTime = performance.now();
        requestAnimationFrame(render);
    }

    window.addEventListener('resize', () => {
        needsResize = true;
        generateStars();
    });

    init();
})();
