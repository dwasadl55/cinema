// سينما البيت — سيرفر الغرف والمزامنة والإشارات (WebRTC signaling)
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 2e6 });

const PORT = process.env.PORT || 3000;
const MAX_USERS = Number(process.env.MAX_USERS || 10);

// الملفات المسموح بعرضها فقط
const PUBLIC = ['index.html', 'app.js', 'style.css', 'manifest.json', 'sw.js', 'icon-192.png', 'icon-512.png', 'maskable-192.png', 'maskable-512.png', 'apple-touch-icon.png'];
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
for (const f of PUBLIC) app.get('/' + f, (req, res) => res.sendFile(path.join(__dirname, f)));
app.get('/vendor/hls.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/hls.js/dist/hls.min.js')));

// خوادم الاتصال الصوتي. أضف TURN من متغيرات البيئة للشبكات المحمية (بيانات الموبايل)
app.get('/ice', (req, res) => {
  const iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (process.env.TURN_URL) {
    iceServers.push({
      urls: process.env.TURN_URL.split(',').map(s => s.trim()),
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_PASSWORD,
    });
  }
  res.json({ iceServers });
});

const rooms = new Map();
const emptyState = () => ({ source: null, playing: false, time: 0, updatedAt: Date.now() });
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const isWebUrl = u => { try { return ['http:', 'https:'].includes(new URL(u).protocol); } catch { return false; } };

function publicRoom(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    everyoneControls: room.everyoneControls,
    state: room.state,
    subtitles: room.subtitles,
    users: [...room.users.values()],
    serverNow: Date.now(),
  };
}
const broadcast = room => io.to(room.code).emit('room', publicRoom(room));

function validSource(src, socketId) {
  if (src === null) return null;
  if (!src || typeof src !== 'object') return undefined;
  if (src.type === 'youtube' && /^[\w-]{11}$/.test(src.id)) return { type: 'youtube', id: src.id };
  if (src.type === 'url' && isWebUrl(src.url)) return { type: 'url', url: clean(src.url, 2000) };
  if (src.type === 'live' && src.streamId) return { type: 'live', streamId: clean(src.streamId, 100), owner: socketId };
  return undefined;
}

io.on('connection', socket => {
  let room = null;
  let lastMsg = 0;
  const me = () => room?.users.get(socket.id);
  const isHost = () => room && room.hostId === socket.id;
  const canControl = () => room && (isHost() || room.everyoneControls);

  socket.on('join', ({ code, name, password, create } = {}, ack) => {
    if (typeof ack !== 'function' || room) return;
    name = clean(name, 24);
    if (!name) return ack({ error: 'اكتب اسمك' });
    password = clean(password, 50);
    let target;
    if (create) {
      do code = crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase(); while (rooms.has(code));
      target = { code, password, hostId: socket.id, everyoneControls: false, users: new Map(), chat: [], state: emptyState(), subtitles: null };
      rooms.set(code, target);
    } else {
      target = rooms.get(clean(code, 10).toUpperCase());
      if (!target) return ack({ error: 'الغرفة غير موجودة' });
      if (target.password && target.password !== password) return ack({ error: 'كلمة السر غلط' });
      if (target.users.size >= MAX_USERS) return ack({ error: 'القاعة ممتلئة' });
    }
    room = target;
    const peers = [...room.users.keys()];
    room.users.set(socket.id, { id: socket.id, name, mic: false });
    socket.join(room.code);
    ack({ ok: true, id: socket.id, peers, room: publicRoom(room), chat: room.chat });
    socket.to(room.code).emit('system', `${name} دخل القاعة 🎟️`);
    broadcast(room);
  });

  socket.on('source', src => {
    if (!canControl()) return;
    const source = validSource(src, socket.id);
    if (source === undefined) return;
    room.state = { source, playing: false, time: 0, updatedAt: Date.now() };
    room.subtitles = null;
    broadcast(room);
  });

  socket.on('playback', ({ playing, time } = {}) => {
    if (!canControl() || !Number.isFinite(time)) return;
    Object.assign(room.state, { playing: !!playing, time: Math.max(0, time), updatedAt: Date.now() });
    broadcast(room);
  });

  socket.on('options', ({ everyoneControls } = {}) => {
    if (!isHost()) return;
    room.everyoneControls = !!everyoneControls;
    broadcast(room);
  });

  socket.on('subtitles', cues => {
    if (!canControl()) return;
    if (cues === null) room.subtitles = null;
    else if (Array.isArray(cues)) {
      room.subtitles = cues.slice(0, 5000)
        .filter(c => c && Number.isFinite(c.s) && Number.isFinite(c.e))
        .map(c => ({ s: c.s, e: c.e, t: clean(c.t, 300) }));
    } else return;
    broadcast(room);
  });

  socket.on('countdown', () => { if (canControl()) io.to(room.code).emit('countdown'); });

  socket.on('chat', text => {
    text = clean(text, 500);
    if (!me() || !text || Date.now() - lastMsg < 300) return;
    lastMsg = Date.now();
    const msg = { from: socket.id, name: me().name, text };
    room.chat.push(msg);
    if (room.chat.length > 100) room.chat.shift();
    io.to(room.code).emit('chat', msg);
  });

  socket.on('react', emoji => {
    if (me() && ['😂', '😍', '😱', '😢', '👏', '🔥', '🍿'].includes(emoji)) io.to(room.code).emit('react', emoji);
  });

  socket.on('mic', on => { if (me()) { me().mic = !!on; broadcast(room); } });

  socket.on('signal', ({ to, data } = {}) => {
    if (room?.users.has(to)) io.to(to).emit('signal', { from: socket.id, data });
  });

  socket.on('time-sync', ack => typeof ack === 'function' && ack(Date.now()));

  socket.on('disconnect', () => {
    if (!room) return;
    const user = me();
    room.users.delete(socket.id);
    if (!room.users.size) return void rooms.delete(room.code);
    if (room.state.source?.owner === socket.id) room.state = emptyState();
    if (room.hostId === socket.id) room.hostId = room.users.keys().next().value;
    socket.to(room.code).emit('peer-left', socket.id);
    socket.to(room.code).emit('system', `${user.name} طلع من القاعة`);
    broadcast(room);
  });
});

server.listen(PORT, () => console.log(`🎬 سينما البيت شغالة على http://localhost:${PORT}`));
