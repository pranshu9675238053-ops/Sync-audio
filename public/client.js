// ══════════════════════════════════════════════════════════════════════════════
// CLIENT.JS — Synchronized Audio Player
// ══════════════════════════════════════════════════════════════════════════════

const socket = io();

// ── State ────────────────────────────────────────────────────────────────────
let audioContext = null;
let audioBuffer = null;
let activeSource = null;
let timeOffset = 0;        // localTime + timeOffset ≈ serverTime
let isHost = false;
let currentRoomId = null;
let syncRounds = 0;
const SYNC_ROUNDS = 8;     // number of ping-pong rounds for clock sync

// ── DOM refs ─────────────────────────────────────────────────────────────────
const screens = {
  lobby:  document.getElementById("screen-lobby"),
  room:   document.getElementById("screen-room"),
};
const el = (id) => document.getElementById(id);

// Lobby
const btnCreate   = el("btn-create");
const btnJoin     = el("btn-join");
const inputRoom   = el("input-room");
const inputUrl    = el("input-url");
const lobbyError  = el("lobby-error");

// Room
const roomIdDisplay   = el("room-id");
const roomIdCopy      = el("room-id-copy");
const syncStatus      = el("sync-status");
const syncBar         = el("sync-bar");
const bufferStatus    = el("buffer-status");
const bufferBar       = el("buffer-bar");
const clientList      = el("client-list");
const btnPlay         = el("btn-play");
const btnStop         = el("btn-stop");
const playbackStatus  = el("playback-status");
const hostControls    = el("host-controls");
const offsetDisplay   = el("offset-display");
const latencyDisplay  = el("latency-display");

// ── Utility ───────────────────────────────────────────────────────────────────
function showScreen(name) {
  Object.values(screens).forEach((s) => s.classList.add("hidden"));
  screens[name].classList.remove("hidden");
}

function serverNow() {
  return Date.now() + timeOffset;
}

function log(msg, type = "info") {
  console.log(`[${type.toUpperCase()}] ${msg}`);
}

// ── Clock Synchronization (ping-pong) ────────────────────────────────────────
// Algorithm:
//   1. Record t0 (client send time)
//   2. Server stamps t1 (server receive/send time) and echoes
//   3. Client receives at t2
//   RTT = t2 - t0
//   Offset = serverTime - (t0 + RTT/2)
//            = serverTime - t0 - RTT/2

function runClockSync() {
  syncRounds = 0;
  const offsets = [];
  const latencies = [];

  syncStatus.textContent = "Syncing clock…";
  syncBar.style.width = "0%";

  function sendPing() {
    socket.emit("time_sync", { clientSendTime: Date.now() });
  }

  socket.on("time_sync_response", (data) => {
    const t2 = Date.now();
    const t0 = data.clientSendTime;
    const t1 = data.serverTime;
    const rtt = t2 - t0;
    const offset = t1 - t0 - rtt / 2;

    offsets.push(offset);
    latencies.push(rtt);
    syncRounds++;

    const pct = Math.round((syncRounds / SYNC_ROUNDS) * 100);
    syncBar.style.width = pct + "%";

    if (syncRounds < SYNC_ROUNDS) {
      setTimeout(sendPing, 80);
    } else {
      // Remove outliers (trim top & bottom 1 sample), then average
      offsets.sort((a, b) => a - b);
      const trimmed = offsets.slice(1, -1);
      timeOffset = Math.round(trimmed.reduce((s, v) => s + v, 0) / trimmed.length);

      const avgLatency = Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length);

      offsetDisplay.textContent = `Clock offset: ${timeOffset > 0 ? "+" : ""}${timeOffset} ms`;
      latencyDisplay.textContent = `Avg latency: ${avgLatency} ms`;
      syncStatus.textContent = "Clock synced ✓";
      syncBar.style.width = "100%";
      syncBar.classList.add("done");

      log(`Clock synced. Offset=${timeOffset}ms, Latency=${avgLatency}ms`);

      // Now start buffering
      loadAudio();
    }
  });

  sendPing();
}

// ── Audio Loading ─────────────────────────────────────────────────────────────
function getAudioContext() {
  if (!audioContext) {
    audioContext = new (window.AudioContext || window.webkitAudioContext)();
  }
  return audioContext;
}

function loadAudio() {
  const ctx = getAudioContext();
  bufferStatus.textContent = "Fetching audio…";
  bufferBar.style.width = "5%";

  // Get URL from room state (set when room_state arrives)
  const url = window._audioUrl;
  if (!url) {
    bufferStatus.textContent = "No audio URL provided.";
    return;
  }

  const xhr = new XMLHttpRequest();
  xhr.open("GET", url, true);
  xhr.responseType = "arraybuffer";

  xhr.onprogress = (e) => {
    if (e.lengthComputable) {
      const pct = Math.round((e.loaded / e.total) * 100);
      bufferBar.style.width = pct + "%";
      bufferStatus.textContent = `Buffering… ${pct}%`;
    }
  };

  xhr.onload = () => {
    bufferStatus.textContent = "Decoding audio…";
    ctx.decodeAudioData(
      xhr.response,
      (decoded) => {
        audioBuffer = decoded;
        bufferBar.style.width = "100%";
        bufferBar.classList.add("done");
        bufferStatus.textContent = `Ready ✓ (${decoded.duration.toFixed(1)}s, ${decoded.numberOfChannels}ch)`;
        log("Audio buffered and decoded.");
        socket.emit("client_ready");
      },
      (err) => {
        bufferStatus.textContent = `Decode error: ${err.message}`;
        log(err, "error");
      }
    );
  };

  xhr.onerror = () => {
    bufferStatus.textContent = "Network error fetching audio.";
  };

  xhr.send();
}

// ── Synchronized Playback ─────────────────────────────────────────────────────
function schedulePlay(playAtServerMs) {
  if (!audioBuffer) {
    playbackStatus.textContent = "⚠ Audio not buffered yet.";
    return;
  }

  const ctx = getAudioContext();

  // If AudioContext was suspended (browser autoplay policy), resume it now
  if (ctx.state === "suspended") {
    ctx.resume();
  }

  // Convert server timestamp → AudioContext time
  //   serverNow()   ≈ current server time in ms
  //   ctx.currentTime = elapsed seconds since AudioContext was created
  //
  //   delayMs = playAtServerMs - serverNow()          (how many ms until play)
  //   playAtAudioCtx = ctx.currentTime + delayMs/1000 (AudioContext seconds)

  const delayMs = playAtServerMs - serverNow();
  const playAtAudioCtx = ctx.currentTime + Math.max(0, delayMs / 1000);

  log(`schedulePlay: delayMs=${delayMs.toFixed(1)}, audioCtxTime=${playAtAudioCtx.toFixed(4)}`);

  // Stop any existing source
  stopAudio();

  const source = ctx.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(ctx.destination);
  source.start(playAtAudioCtx);
  activeSource = source;

  if (delayMs > 0) {
    playbackStatus.textContent = `Starting in ${(delayMs / 1000).toFixed(1)}s…`;
    setTimeout(() => {
      playbackStatus.textContent = "▶ Playing";
    }, delayMs);
  } else {
    playbackStatus.textContent = "▶ Playing (late by " + Math.abs(delayMs).toFixed(0) + "ms)";
  }

  source.onended = () => {
    if (activeSource === source) {
      playbackStatus.textContent = "Playback finished.";
      activeSource = null;
    }
  };
}

function stopAudio() {
  if (activeSource) {
    try { activeSource.stop(); } catch (_) {}
    activeSource = null;
  }
  playbackStatus.textContent = "⏹ Stopped";
}

// ── Room UI helpers ───────────────────────────────────────────────────────────
function renderClients(clients) {
  clientList.innerHTML = "";
  clients.forEach((c) => {
    const div = document.createElement("div");
    div.className = "client-item";

    const badge = document.createElement("span");
    badge.className = "client-badge";

    const dot = document.createElement("span");
    dot.className = "dot " + (c.ready ? "dot-ready" : "dot-waiting");

    const label = document.createElement("span");
    label.textContent =
      (c.isHost ? "👑 Host" : "📱 Guest") +
      (c.ready ? " — Ready" : " — Buffering…");

    badge.appendChild(dot);
    badge.appendChild(label);
    div.appendChild(badge);
    clientList.appendChild(div);
  });
}

// ── Socket Events ─────────────────────────────────────────────────────────────
socket.on("room_created", ({ roomId }) => {
  currentRoomId = roomId;
  isHost = true;
  roomIdDisplay.textContent = roomId;
  showScreen("room");
  hostControls.classList.remove("hidden");
  runClockSync();
});

socket.on("room_state", (state) => {
  // Store audio URL for use during loading
  window._audioUrl = state.audioUrl;

  renderClients(state.clients);

  // Enable play only for host when all clients are ready
  if (isHost) {
    btnPlay.disabled = !state.allReady;
    btnPlay.title = state.allReady ? "" : "Waiting for all clients to buffer…";
  }

  const count = state.clients.length;
  const ready = state.clients.filter((c) => c.ready).length;
  if (count > 0 && ready < count) {
    playbackStatus.textContent = `Waiting for devices… (${ready}/${count} ready)`;
  }
});

socket.on("play_at", ({ playAt }) => {
  log(`play_at received: ${playAt} (in ${playAt - serverNow()}ms)`);
  schedulePlay(playAt);
  btnPlay.disabled = true;
  btnStop.disabled = false;
});

socket.on("stop", () => {
  stopAudio();
  btnPlay.disabled = false;
  btnStop.disabled = true;
});

socket.on("promoted_to_host", () => {
  isHost = true;
  hostControls.classList.remove("hidden");
  playbackStatus.textContent = "You are now the host.";
});

socket.on("error", ({ message }) => {
  lobbyError.textContent = message;
  lobbyError.classList.remove("hidden");
});

// ── Lobby actions ─────────────────────────────────────────────────────────────
btnCreate.addEventListener("click", () => {
  const audioUrl = inputUrl.value.trim() || null;
  socket.emit("create_room", { audioUrl });
});

btnJoin.addEventListener("click", () => {
  const roomId = inputRoom.value.trim().toUpperCase();
  if (!roomId) {
    lobbyError.textContent = "Please enter a Room ID.";
    lobbyError.classList.remove("hidden");
    return;
  }
  lobbyError.classList.add("hidden");

  // Pre-fill audio URL if host set it in the room_state
  currentRoomId = roomId;
  isHost = false;
  socket.emit("join_room", { roomId });
  showScreen("room");
  runClockSync();
});

// ── Room actions ──────────────────────────────────────────────────────────────
btnPlay.addEventListener("click", () => {
  socket.emit("play");
});

btnStop.addEventListener("click", () => {
  socket.emit("stop");
  btnPlay.disabled = false;
  btnStop.disabled = true;
});

roomIdCopy.addEventListener("click", () => {
  const shareUrl = `${location.origin}?room=${currentRoomId}`;
  navigator.clipboard.writeText(shareUrl).then(() => {
    roomIdCopy.textContent = "Copied!";
    setTimeout(() => (roomIdCopy.textContent = "Copy Link"), 2000);
  });
});

// ── Auto-join via URL param ───────────────────────────────────────────────────
window.addEventListener("load", () => {
  const params = new URLSearchParams(location.search);
  const roomParam = params.get("room");
  if (roomParam) {
    inputRoom.value = roomParam.toUpperCase();
    // Small delay so the page renders first
    setTimeout(() => btnJoin.click(), 300);
  }
});
