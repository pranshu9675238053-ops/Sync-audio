const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  pingInterval: 2000,
  pingTimeout: 5000,
});

app.use(express.static(path.join(__dirname, "public")));

// rooms[roomId] = { hostId, clients: Map<socketId, {ready, offset}>, audioUrl, state }
const rooms = new Map();

function generateRoomId() {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}

function broadcastRoomState(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;

  const clients = Array.from(room.clients.entries()).map(([id, data]) => ({
    id,
    ready: data.ready,
    isHost: id === room.hostId,
  }));

  const allReady =
    clients.length > 0 && clients.every((c) => c.ready);

  io.to(roomId).emit("room_state", {
    roomId,
    clients,
    allReady,
    audioUrl: room.audioUrl,
    state: room.state,
    hostId: room.hostId,
  });
}

io.on("connection", (socket) => {
  console.log(`[+] Connected: ${socket.id}`);

  // ── Time sync ping/pong ──────────────────────────────────────────────────
  // Client sends { clientSendTime } → server echoes back with serverTime
  socket.on("time_sync", (data) => {
    socket.emit("time_sync_response", {
      clientSendTime: data.clientSendTime,
      serverTime: Date.now(),
    });
  });

  // ── Create room ──────────────────────────────────────────────────────────
  socket.on("create_room", ({ audioUrl }) => {
    const roomId = generateRoomId();
    rooms.set(roomId, {
      hostId: socket.id,
      clients: new Map([[socket.id, { ready: false }]]),
      audioUrl: audioUrl || null,
      state: "waiting", // waiting | playing | stopped
    });
    socket.join(roomId);
    socket.data.roomId = roomId;
    console.log(`[Room] Created ${roomId} by ${socket.id}`);
    socket.emit("room_created", { roomId });
    broadcastRoomState(roomId);
  });

  // ── Join room ────────────────────────────────────────────────────────────
  socket.on("join_room", ({ roomId }) => {
    const room = rooms.get(roomId);
    if (!room) {
      socket.emit("error", { message: `Room "${roomId}" not found.` });
      return;
    }
    room.clients.set(socket.id, { ready: false });
    socket.join(roomId);
    socket.data.roomId = roomId;
    console.log(`[Room] ${socket.id} joined ${roomId}`);
    broadcastRoomState(roomId);
  });

  // ── Client finished buffering ────────────────────────────────────────────
  socket.on("client_ready", () => {
    const roomId = socket.data.roomId;
    const room = rooms.get(roomId);
    if (!room) return;
    const client = room.clients.get(socket.id);
    if (client) client.ready = true;
    console.log(`[Ready] ${socket.id} in ${roomId}`);
    broadcastRoomState(roomId);
  });

  // ── Host triggers play ───────────────────────────────────────────────────
  socket.on("play", () => {
    const roomId = socket.data.roomId;
    const room = rooms.get(roomId);
    if (!room || socket.id !== room.hostId) return;

    // Schedule playback 3 seconds from now so all clients can prepare
    const playAt = Date.now() + 3000;
    room.state = "playing";
    console.log(`[Play] Room ${roomId} → playAt=${playAt}`);
    io.to(roomId).emit("play_at", { playAt });
    broadcastRoomState(roomId);
  });

  // ── Host triggers stop ───────────────────────────────────────────────────
  socket.on("stop", () => {
    const roomId = socket.data.roomId;
    const room = rooms.get(roomId);
    if (!room || socket.id !== room.hostId) return;
    room.state = "stopped";
    io.to(roomId).emit("stop");
    broadcastRoomState(roomId);
  });

  // ── Disconnect ───────────────────────────────────────────────────────────
  socket.on("disconnect", () => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;

    room.clients.delete(socket.id);
    console.log(`[-] Disconnected: ${socket.id} from ${roomId}`);

    if (room.clients.size === 0) {
      rooms.delete(roomId);
      console.log(`[Room] Deleted empty room ${roomId}`);
      return;
    }

    // Promote new host if host left
    if (room.hostId === socket.id) {
      room.hostId = room.clients.keys().next().value;
      io.to(room.hostId).emit("promoted_to_host");
      console.log(`[Room] New host: ${room.hostId}`);
    }

    broadcastRoomState(roomId);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n🎵 Sync Audio Server running at http://localhost:${PORT}\n`);
});
