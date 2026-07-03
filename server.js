const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const multer = require('multer');
const { Server } = require('socket.io');
const { nanoid } = require('nanoid');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1GB

// Use /tmp — works on every free host, auto-cleared on restart (perfect for us)
const UPLOAD_DIR = path.join(os.tmpdir(), 'roomingo-uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

console.log('Upload dir:', UPLOAD_DIR);

// In-memory room state
const rooms = {};

function getOrCreateRoom(code) {
  if (!rooms[code]) {
    rooms[code] = {
      users: [],
      video: null,
      hostId: null,
      state: { playing: false, time: 0, updatedAt: Date.now() }
    };
  }
  return rooms[code];
}

// Multer — stores in /tmp/roomingo-uploads/<code>/
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(UPLOAD_DIR, req.params.code);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.mp4';
    cb(null, 'movie' + ext);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    const allowed = ['.mp4', '.webm', '.ogg', '.mov', '.mkv', '.avi'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowed.includes(ext)) cb(null, true);
    else cb(new Error('Unsupported video format. Use mp4, webm, mov, or mkv.'));
  }
});

app.use(express.json());

// ── Video streaming route (reads from /tmp, supports range requests for scrubbing) ──
app.get('/stream/:code/:filename', (req, res) => {
  const filePath = path.join(UPLOAD_DIR, req.params.code, req.params.filename);
  if (!fs.existsSync(filePath)) return res.status(404).send('Video not found');

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': 'video/mp4'
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes'
    });
    fs.createReadStream(filePath).pipe(res);
  }
});

// Static files (homepage, room page)
app.use(express.static(path.join(__dirname, 'public')));

// ── API: Create room ──
app.post('/api/room', (req, res) => {
  const code = nanoid(6).toUpperCase();
  getOrCreateRoom(code);
  res.json({ code });
});

// ── API: Check room ──
app.get('/api/room/:code', (req, res) => {
  const room = rooms[req.params.code];
  if (!room) return res.json({ exists: false });
  res.json({ exists: true, full: room.users.length >= 2, hasVideo: !!room.video });
});

// ── API: Upload video ──
app.post('/api/room/:code/upload', (req, res) => {
  const code = req.params.code;
  const room = rooms[code];
  if (!room) return res.status(404).json({ error: 'Room not found' });

  upload.single('video')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File exceeds 1GB limit.' });
      return res.status(400).json({ error: err.message });
    }
    if (!req.file) return res.status(400).json({ error: 'No file received.' });

    // Point to the /stream/ route, not /uploads/
    room.video = `/stream/${code}/${req.file.filename}`;
    room.state = { playing: false, time: 0, updatedAt: Date.now() };
    io.to(code).emit('video-ready', { url: room.video });
    res.json({ url: room.video });
  });
});

// ── Socket.io ──
io.on('connection', (socket) => {
  let joinedCode = null;
  let userName = 'Guest';

  socket.on('join-room', ({ code, name }, cb) => {
    const room = rooms[code];
    if (!room) return cb({ error: 'Room does not exist.' });
    if (room.users.length >= 2) return cb({ error: 'Room is full (2/2).' });

    joinedCode = code;
    userName = (name || 'Guest').slice(0, 20);
    socket.join(code);
    room.users.push(socket.id);
    if (!room.hostId) room.hostId = socket.id;

    cb({
      ok: true,
      isHost: room.hostId === socket.id,
      video: room.video,
      state: room.state,
      peerCount: room.users.length
    });

    socket.to(code).emit('peer-joined', { peerCount: room.users.length, name: userName });
    socket.to(code).emit('chat-system', `${userName} joined the room.`);
  });

  socket.on('sync-event', (payload) => {
    if (!joinedCode) return;
    const room = rooms[joinedCode];
    if (!room) return;
    room.state = { playing: payload.playing, time: payload.time, updatedAt: Date.now() };
    socket.to(joinedCode).emit('sync-event', room.state);
  });

  socket.on('chat-message', ({ text }) => {
    if (!joinedCode || !text) return;
    io.to(joinedCode).emit('chat-message', { name: userName, text: String(text).slice(0, 500) });
  });

  socket.on('typing', (isTyping) => {
    if (!joinedCode) return;
    socket.to(joinedCode).emit('typing', { name: userName, isTyping });
  });

  socket.on('disconnect', () => {
    if (!joinedCode) return;
    const room = rooms[joinedCode];
    if (!room) return;

    room.users = room.users.filter(id => id !== socket.id);
    if (room.hostId === socket.id) room.hostId = room.users[0] || null;
    io.to(joinedCode).emit('peer-left', { peerCount: room.users.length, name: userName });
    io.to(joinedCode).emit('chat-system', `${userName} left the room.`);

    // When room is empty → delete video file immediately + remove room
    if (room.users.length === 0) {
      setTimeout(() => {
        if (rooms[joinedCode] && rooms[joinedCode].users.length === 0) {
          const dir = path.join(UPLOAD_DIR, joinedCode);
          fs.rm(dir, { recursive: true, force: true }, () => {
            console.log(`Room ${joinedCode} cleared — video deleted.`);
          });
          delete rooms[joinedCode];
        }
      }, 5000); // 5 second grace (in case of brief disconnect)
    }
  });
});

server.listen(PORT, () => {
  console.log(`Roomingo live → http://localhost:${PORT}`);
});
