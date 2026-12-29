// سينما البيت 2 — صنع بواسطة عادل دواس
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { openStore } = require('./store');

const PORT = process.env.PORT || 3000;
const MAX_USERS = 10;
const FREE_VIEWS = 4, FREE_WINDOW = 3 * 864e5;
const FILM_COST = 10, WELCOME = 50, DAILY = 5;
const REF_BONUS = 10, REF_MAX = 20;
const PROD = !!process.env.RENDER || process.env.NODE_ENV === 'production';

const app = express();
app.disable('x-powered-by');
const server = http.createServer(app);
let store;

/* ---------- أدوات الحماية ---------- */
const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const str = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, max) : '');
const isUsername = u => typeof u === 'string' && /^[a-z0-9_]{3,20}$/.test(u);
const isB64 = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max && /^[A-Za-z0-9+/]+=*$/.test(v);
const sha = v => crypto.createHash('sha256').update(v).digest('hex');
const scrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 64, (e, k) => (e ? no(e) : ok(k))));
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  let h = hits.get(key);
  if (!h || h.reset < now) hits.set(key, (h = { n: 0, reset: now + windowMs }));
  return ++h.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (h.reset < now) hits.delete(k); }, 60000).unref();
const clientIp = req => String(req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop() || req.socket.remoteAddress).trim();
const sameOrigin = req => { const o = req.headers.origin; if (!o) return false; try { return new URL(o).host === req.headers.host; } catch { return false; } };

app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; script-src 'self' https://www.youtube.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://i.ytimg.com; media-src 'self' https: blob:; connect-src 'self' https: wss:; frame-src https://www.youtube.com; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), geolocation=(), microphone=(self)',
  });
  if (PROD) res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
});

/* ---------- الأسماء والحظر ---------- */
const handleOf = u => u.handle || u.username;
const avOf = u => (u.avatar ? u.avatarV || 1 : 0);
// الحظر يسري بالاتجاهين
const blk = (a, b) => !!(a.blocked?.includes(b.username) || b.blocked?.includes(a.username));
async function findByName(name) {
  name = str(name, 20).toLowerCase();
  if (!isUsername(name)) return null;
  const id = await store.owner(name);
  return id ? store.getUser(id) : null;
}

/* ---------- الملفات المسموحة فقط ---------- */
const PUBLIC = ['index.html', 'app.js', 'account.js', 'style.css', 'manifest.json', 'sw.js', 'icon-192.png', 'icon-512.png', 'maskable-512.png', 'apple-touch-icon.png'];
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
for (const f of PUBLIC) app.get('/' + f, (req, res) => res.sendFile(path.join(__dirname, f)));
for (const w of [400, 700, 800]) for (const set of ['arabic', 'latin'])
  app.get(`/vendor/tajawal-${set}-${w}.woff2`, (req, res) => res.set('Cache-Control', 'public, max-age=2592000').sendFile(path.join(__dirname, `node_modules/@fontsource/tajawal/files/tajawal-${set}-${w}-normal.woff2`)));
app.get('/vendor/hls.js', (req, res) => res.sendFile(path.join(__dirname, 'node_modules/hls.js/dist/hls.min.js')));

/* ---------- الحسابات ---------- */
const cookieOf = req => /(?:^|;\s*)s=([a-z0-9_]{3,20})\.([a-f0-9]{64})/.exec(req.headers.cookie || '');
async function sessionUser(req) {
  const m = cookieOf(req);
  if (!m) return null;
  const u = await store.getUser(m[1]);
  const h = sha(m[2]);
  return u && u.sessions.some(s => s.h === h && s.exp > Date.now()) ? u : null;
}
async function startSession(res, u) {
  const token = crypto.randomBytes(32).toString('hex');
  u.sessions = [...u.sessions.filter(s => s.exp > Date.now()).slice(-4), { h: sha(token), exp: Date.now() + 30 * 864e5 }];
  await store.saveUser(u);
  res.cookie('s', `${u.username}.${token}`, { httpOnly: true, sameSite: 'strict', secure: PROD, maxAge: 30 * 864e5, path: '/' });
}
function refresh(u) {
  if (u.freeStart && Date.now() - u.freeStart >= FREE_WINDOW) { u.freeStart = 0; u.freeUsed = 0; }
  const day = new Date().toISOString().slice(0, 10);
  if (u.lastDaily !== day) { u.lastDaily = day; u.coins += DAILY; store.saveUser(u).catch(console.error); }
}
function profile(u) {
  refresh(u);
  return {
    username: u.username, handle: handleOf(u), av: avOf(u), name: u.name, coins: u.coins, watched: u.watched,
    freeLeft: FREE_VIEWS - u.freeUsed, freeResetAt: u.freeStart ? u.freeStart + FREE_WINDOW : 0,
    filmCost: FILM_COST, refBonus: REF_BONUS, refCount: u.refCount || 0, refMax: REF_MAX, friends: u.friends, requests: u.requests, pub: u.pub, wrapped: u.wrapped, persistent: store.persistent,
  };
}

const api = express.Router();
const smallJson = express.json({ limit: '10kb' }), avatarJson = express.json({ limit: '40kb' });
api.use((req, res, next) => (req.path === '/avatar' ? avatarJson : smallJson)(req, res, next));
api.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (req.method !== 'GET' && !sameOrigin(req)) return res.status(403).json({ error: 'طلب مرفوض' });
  const picture = req.method === 'GET' && req.path.startsWith('/avatar/');
  if (limited((picture ? 'img:' : 'api:') + clientIp(req), picture ? 600 : 120, 60000)) return res.status(429).json({ error: 'طلبات كتير، استنى شوي' });
  next();
});
const route = fn => (req, res, next) => fn(req, res).catch(next);

// المتصفح يرسل authKey مشتقاً من كلمة السر، فكلمة السر نفسها لا تصل للسيرفر
api.post('/register', route(async (req, res) => {
  const b = obj(req.body), username = str(b.username, 20).toLowerCase(), name = str(b.name, 24);
  if (!isUsername(username)) return res.status(400).json({ error: 'اسم المستخدم: 3-20 حرف إنكليزي أو رقم أو _' });
  if (!name || !isB64(b.authKey, 40, 60) || !isB64(b.pub, 80, 200) || !isB64(b.wrapped, 100, 500)) return res.status(400).json({ error: 'بيانات ناقصة' });
  if (limited('reg:' + clientIp(req), 5, 864e5)) return res.status(429).json({ error: 'وصلت لحد إنشاء الحسابات اليوم' });
  const salt = crypto.randomBytes(16);
  const ip = sha('ip:' + clientIp(req)).slice(0, 16);
  let inviter = b.ref ? await findByName(b.ref) : null;
  if (inviter?.username === username) inviter = null;
  const u = {
    // لا مكافأة إذا الداعي والمدعو من نفس الشبكة
    ip, ref: inviter && inviter.ip !== ip ? inviter.username : null, refCount: 0,
    username, name, salt: salt.toString('hex'), hash: (await scrypt(b.authKey, salt)).toString('hex'),
    pub: b.pub, wrapped: b.wrapped, coins: WELCOME, watched: 0, freeUsed: 0, freeStart: 0,
    lastDaily: new Date().toISOString().slice(0, 10), tickets: {}, friends: [], requests: [], sessions: [],
  };
  if (!(await store.claim(username, username)) || !(await store.createUser(u))) return res.status(409).json({ error: 'اسم المستخدم مأخوذ' });
  await startSession(res, u);
  res.json(profile(u));
}));
// معرّف الحساب ثابت (يدخل في اشتقاق المفتاح)، واسم @ ممكن يتغير
api.post('/prelogin', route(async (req, res) => {
  const name = str(obj(req.body).username, 20).toLowerCase();
  if (limited('pre:' + clientIp(req), 30, 15 * 60000)) return res.status(429).json({ error: 'محاولات كتير، جرّب بعد ربع ساعة' });
  res.json({ id: (isUsername(name) && await store.owner(name)) || name });
}));
api.get('/available', route(async (req, res) => {
  const name = str(req.query.u, 20).toLowerCase();
  if (limited('avail:' + clientIp(req), 40, 60000)) return res.status(429).json({ error: 'على مهلك شوي' });
  if (!isUsername(name)) return res.json({ available: false, reason: 'format' });
  const u = await sessionUser(req);
  const o = await store.owner(name);
  res.json({ available: !o || o === u?.username });
}));
api.post('/login', route(async (req, res) => {
  const b = obj(req.body);
  let username = str(b.username, 20).toLowerCase();
  if (isUsername(username)) username = (await store.owner(username)) || username;
  if (limited('login:' + clientIp(req), 20, 15 * 60000) || limited('user:' + username + ':' + clientIp(req), 6, 15 * 60000))
    return res.status(429).json({ error: 'محاولات كتير، جرّب بعد ربع ساعة' });
  const u = isUsername(username) ? await store.getUser(username) : null;
  const salt = u ? Buffer.from(u.salt, 'hex') : Buffer.alloc(16);
  const key = await scrypt(str(b.authKey, 60), salt);
  if (!u || !same(key, Buffer.from(u.hash, 'hex'))) return res.status(401).json({ error: 'اسم المستخدم أو كلمة السر غلط' });
  await startSession(res, u);
  res.json(profile(u));
}));
api.use(route(async (req, res) => {
  req.user = await sessionUser(req);
  if (!req.user) return res.status(401).json({ error: 'سجّل الدخول' });
  req.next();
}));
api.get('/me', (req, res) => res.json(profile(req.user)));
api.post('/logout', route(async (req, res) => {
  const h = sha(cookieOf(req)[2]);
  req.user.sessions = req.user.sessions.filter(s => s.h !== h);
  await store.saveUser(req.user);
  io.in('u:' + req.user.username).disconnectSockets(true);
  res.clearCookie('s').json({ ok: true });
}));
api.post('/name', route(async (req, res) => {
  const name = str(obj(req.body).name, 24);
  if (!name) return res.status(400).json({ error: 'اكتب اسم' });
  req.user.name = name;
  await store.saveUser(req.user);
  res.json(profile(req.user));
}));
/* ---------- البروفايل والحظر ---------- */
async function target(req) {
  const id = str(req.params.id || obj(req.body).id, 20);
  return isUsername(id) ? store.getUser(id) : null;
}
api.get('/profile/:id', route(async (req, res) => {
  const me = req.user, o = await target(req);
  if (!o || o.blocked?.includes(me.username)) return res.status(404).json({ error: 'البروفايل غير متاح' });
  const blockedByMe = !!me.blocked?.includes(o.username);
  // معلومات عامة فقط
  res.json({ id: o.username, handle: handleOf(o), name: o.name, av: avOf(o), watched: o.watched, self: o === me, blockedByMe,
    friend: me.friends.includes(o.username), incoming: me.requests.includes(o.username), sent: o.requests.includes(me.username) });
}));
api.get('/avatar/:id', route(async (req, res) => {
  const o = await target(req);
  if (!o?.avatar || o.blocked?.includes(req.user.username)) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=86400').type('image/jpeg').send(Buffer.from(o.avatar, 'base64'));
}));
api.post('/avatar', route(async (req, res) => {
  const image = obj(req.body).image;
  if (limited('av:' + req.user.username, 10, 36e5)) return res.status(429).json({ error: 'على مهلك شوي' });
  if (image === null) { delete req.user.avatar; }
  else {
    if (!isB64(image, 100, 30000) || !image.startsWith('/9j/')) return res.status(400).json({ error: 'صورة غير صالحة' });
    req.user.avatar = image; req.user.avatarV = Date.now();
  }
  await store.saveUser(req.user);
  res.json(profile(req.user));
}));
api.post('/handle', route(async (req, res) => {
  const u = req.user, handle = str(obj(req.body).handle, 20).toLowerCase();
  if (!isUsername(handle)) return res.status(400).json({ error: 'اسم المستخدم: 3-20 حرف إنكليزي أو رقم أو _' });
  if (handle === handleOf(u)) return res.json(profile(u));
  if (limited('handle:' + u.username, 3, 864e5)) return res.status(429).json({ error: 'غيّرت الاسم كتير اليوم، جرّب بكرا' });
  if (handle !== u.username && await store.countNames(u.username) >= 6 && (await store.owner(handle)) !== u.username)
    return res.status(400).json({ error: 'وصلت لحد تغيير الاسم' });
  // الأسماء القديمة تبقى محجوزة لصاحبها حتى لا ينتحلها أحد
  if (!(await store.claim(handle, u.username))) return res.status(409).json({ error: 'اسم المستخدم مأخوذ' });
  u.handle = handle;
  await store.saveUser(u);
  u.friends.forEach(x => io.to('u:' + x).emit('social'));
  res.json(profile(u));
}));
api.get('/blocked', route(async (req, res) => {
  const list = await Promise.all((req.user.blocked || []).map(id => store.getUser(id)));
  res.json({ blocked: list.filter(Boolean).map(o => ({ id: o.username, handle: handleOf(o), name: o.name })) });
}));
api.post('/block', route(async (req, res) => {
  const me = req.user, o = await target(req);
  if (!o || o === me) return res.status(400).json({ error: 'مستخدم غير صالح' });
  me.blocked ||= [];
  if (!me.blocked.includes(o.username)) {
    if (me.blocked.length >= 500) return res.status(400).json({ error: 'قائمة الحظر ممتلئة' });
    me.blocked.push(o.username);
  }
  for (const [a, b] of [[me, o], [o, me]]) {
    a.friends = a.friends.filter(x => x !== b.username);
    a.requests = a.requests.filter(x => x !== b.username);
  }
  await store.saveUser(me); await store.saveUser(o);
  applyBlock(me, o);
  io.to('u:' + me.username).to('u:' + o.username).emit('social');
  res.json({ ok: true });
}));
api.post('/unblock', route(async (req, res) => {
  const me = req.user, o = await target(req);
  if (!o) return res.status(400).json({ error: 'مستخدم غير صالح' });
  me.blocked = (me.blocked || []).filter(x => x !== o.username);
  await store.saveUser(me);
  for (const r of rooms.values()) broadcast(r);
  res.json({ ok: true });
}));
app.use('/api', api);

app.get('/ice', route(async (req, res) => {
  if (!(await sessionUser(req))) return res.status(401).json({});
  const iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (process.env.TURN_URL) iceServers.push({ urls: process.env.TURN_URL.split(',').map(s => s.trim()), username: process.env.TURN_USERNAME, credential: process.env.TURN_PASSWORD });
  res.set('Cache-Control', 'no-store').json({ iceServers });
}));
app.use((err, req, res, next) => { console.error(err.message); res.status(err.status || 500).json({ error: 'صار خطأ' }); });

/* ---------- القاعات ---------- */
const io = new Server(server, {
  maxHttpBufferSize: 2e6,
  allowRequest: (req, cb) => cb(null, !req.headers.origin || sameOrigin(req)),
});
const rooms = new Map();
const emptyState = () => ({ source: null, playing: false, time: 0, updatedAt: Date.now() });
const isWebUrl = u => { try { return ['https:', 'http:'].includes(new URL(u).protocol); } catch { return false; } };

function filmKey(room) {
  const s = room.state.source;
  if (!s) return null;
  if (s.type === 'live') return `live:${room.code}:${s.ownerUser}`;
  return sha(s.type + ':' + (s.id || s.url)).slice(0, 20);
}
function hasTicket(u, room, socketId) {
  const s = room.state.source;
  if (!s) return true;
  if (s.type === 'live' && s.owner === socketId) return true;
  const t = u.tickets[filmKey(room)];
  return !!t && Date.now() - t < (s.type === 'live' ? 6 : 24) * 36e5;
}
function broadcast(room) {
  const all = [...room.users.values()];
  for (const m of all) {
    // كل واحد يشوف القاعة بلا الأشخاص المحظورين معه
    const users = all.filter(x => !blk(m.user, x.user)).map(x => ({ id: x.id, uid: x.user.username, name: x.user.name, av: avOf(x.user), mic: x.mic, ticket: hasTicket(x.user, room, x.id) }));
    const ok = hasTicket(m.user, room, m.id);
    io.to(m.id).emit('room', {
      code: room.code, title: room.title, isPublic: room.isPublic, hostId: room.hostId, everyoneControls: room.everyoneControls,
      state: ok ? room.state : { ...room.state, source: { type: 'locked' } },
      subtitles: ok ? room.subtitles : null, users, serverNow: Date.now(),
    });
  }
}
function toRoom(room, from, event, data) {
  for (const m of room.users.values()) if (!blk(from, m.user)) io.to(m.id).emit(event, data);
}
// يطبَّق الحظر فوراً على القاعات المفتوحة
function applyBlock(a, b) {
  for (const room of [...rooms.values()]) {
    const mine = [...room.users.values()].filter(m => m.user === a), theirs = [...room.users.values()].filter(m => m.user === b);
    if (!mine.length || !theirs.length) continue;
    const host = room.users.get(room.hostId)?.user;
    if (host === a || host === b) {
      for (const m of host === a ? theirs : mine) { io.to(m.id).emit('kicked'); m.leave(); }
    } else {
      for (const x of mine) for (const y of theirs) { io.to(x.id).emit('peer-left', y.id); io.to(y.id).emit('peer-left', x.id); }
      broadcast(room);
    }
  }
}
const publicRooms = viewer => [...rooms.values()].filter(r => r.isPublic && !blk(viewer, r.users.get(r.hostId).user)).slice(0, 50).map(r => ({
  code: r.code, title: r.title, host: r.users.get(r.hostId)?.user.name || '', count: r.users.size, locked: !!r.password, showing: !!r.state.source,
}));
const online = name => (io.sockets.adapter.rooms.get('u:' + name)?.size || 0) > 0;

function validSource(src, socket) {
  if (src === null) return null;
  src = obj(src);
  if (src.type === 'youtube' && typeof src.id === 'string' && /^[\w-]{11}$/.test(src.id)) return { type: 'youtube', id: src.id };
  if (src.type === 'url' && typeof src.url === 'string' && src.url.length <= 2000 && isWebUrl(src.url)) return { type: 'url', url: src.url };
  if (src.type === 'live' && str(src.streamId, 100)) return { type: 'live', streamId: str(src.streamId, 100), owner: socket.id, ownerUser: socket.data.user.username };
  return undefined;
}

io.use(async (socket, next) => {
  try {
    const u = await sessionUser(socket.request);
    if (!u) return next(new Error('auth'));
    if ((io.sockets.adapter.rooms.get('u:' + u.username)?.size || 0) >= 5) return next(new Error('too-many'));
    socket.data.user = u;
    next();
  } catch (e) { next(new Error('server')); }
});

io.on('connection', socket => {
  const user = socket.data.user, me = user.username;
  let room = null;
  socket.join('u:' + me);
  const member = () => room?.users.get(socket.id);
  const isHost = () => room && room.hostId === socket.id;
  const canControl = () => room && (isHost() || room.everyoneControls);
  const tellFriends = () => user.friends.forEach(f => io.to('u:' + f).emit('social'));
  tellFriends();

  // كل رسالة محمية: حد للسرعة، ولا خطأ يوقّع السيرفر
  const on = (event, max, fn) => socket.on(event, async (...args) => {
    const ack = typeof args[args.length - 1] === 'function' ? args.pop() : () => {};
    if (limited(`${me}:${event}`, max, 10000)) return ack({ error: 'على مهلك شوي' });
    try { await fn(args[0], ack); } catch (e) { console.error(event, e.message); ack({ error: 'صار خطأ' }); }
  });

  function leave() {
    if (!room) return;
    const r = room; room = null;
    r.users.delete(socket.id);
    socket.leave('r:' + r.code);
    if (!r.users.size) return void rooms.delete(r.code);
    if (r.state.source?.owner === socket.id) r.state = emptyState();
    if (r.hostId === socket.id) r.hostId = r.users.keys().next().value;
    socket.to('r:' + r.code).emit('peer-left', socket.id);
    toRoom(r, user, 'system', `${user.name} طلع من القاعة`);
    // إذا انتقلت الإدارة لشخص محظور مع أحد الحضور، يخرج ذلك الشخص
    const host = r.users.get(r.hostId).user;
    for (const m of [...r.users.values()]) if (blk(host, m.user)) { io.to(m.id).emit('kicked'); m.leave(); }
    broadcast(r);
  }

  on('rooms', 15, (_, ack) => ack({ rooms: publicRooms(user) }));
  on('join', 8, (data, ack) => {
    const d = obj(data);
    if (room) return ack({ error: 'إنت بقاعة' });
    const password = str(d.password, 50);
    let target;
    if (d.create) {
      if (rooms.size >= 500) return ack({ error: 'السيرفر ممتلئ' });
      let code;
      do code = crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase(); while (rooms.has(code));
      target = { code, title: str(d.title, 40) || `قاعة ${user.name}`, isPublic: !!d.isPublic, password, hostId: socket.id, everyoneControls: false, users: new Map(), chat: [], state: emptyState(), subtitles: null };
      rooms.set(code, target);
    } else {
      target = rooms.get(str(d.code, 10).toUpperCase());
      if (!target || blk(user, target.users.get(target.hostId).user)) return ack({ error: 'القاعة غير موجودة' });
      if (target.password && target.password !== password) {
        if (limited('roompw:' + me, 5, 60000)) return ack({ error: 'محاولات كتير' });
        return ack({ error: target.password && !password ? 'القاعة محمية بكلمة سر' : 'كلمة السر غلط', needPassword: true });
      }
      if (target.users.size >= MAX_USERS) return ack({ error: 'القاعة ممتلئة' });
    }
    room = target;
    const peers = [...room.users.values()].filter(m => !blk(user, m.user)).map(m => m.id);
    toRoom(room, user, 'system', `${user.name} دخل القاعة 🎟️`);
    room.users.set(socket.id, { id: socket.id, user, mic: false, leave });
    socket.join('r:' + room.code);
    ack({ ok: true, id: socket.id, peers, code: room.code, chat: room.chat.filter(c => !blk(user, c.user)).map(c => c.msg) });
    broadcast(room);
  });
  on('leave', 10, (_, ack) => { leave(); ack({ ok: true }); });

  on('ticket', 5, async (_, ack) => {
    if (!room || !room.state.source) return ack({ error: 'ما في عرض' });
    if (hasTicket(user, room, socket.id)) return ack({ ok: true });
    refresh(user);
    if (user.freeUsed < FREE_VIEWS) { if (!user.freeStart) user.freeStart = Date.now(); user.freeUsed++; }
    else if (user.coins >= FILM_COST) user.coins -= FILM_COST;
    else return ack({ error: `رصيدك ما بيكفي. التذكرة ${FILM_COST} سينسر` });
    for (const [k, t] of Object.entries(user.tickets)) if (Date.now() - t > 864e5) delete user.tickets[k];
    user.tickets[filmKey(room)] = Date.now();
    user.watched++;
    await store.saveUser(user);
    // مكافأة الدعوة: مرة واحدة، عند أول فيلم للمدعو
    if (user.watched === 1 && user.ref) {
      const inviter = await store.getUser(user.ref);
      if (inviter && (inviter.refCount || 0) < REF_MAX) {
        inviter.refCount = (inviter.refCount || 0) + 1;
        inviter.coins += REF_BONUS;
        await store.saveUser(inviter);
        io.to('u:' + inviter.username).emit('social');
      }
    }
    ack({ ok: true });
    if (room) broadcast(room);
    socket.emit('social');
  });

  on('source', 10, (src, ack) => {
    if (!canControl()) return;
    const source = validSource(src, socket);
    if (source === undefined) return;
    room.state = { source, playing: false, time: 0, updatedAt: Date.now() };
    room.subtitles = null;
    broadcast(room);
  });
  on('playback', 60, d => {
    const { playing, time } = obj(d);
    if (!canControl() || !member() || !Number.isFinite(time) || !hasTicket(user, room, socket.id)) return;
    Object.assign(room.state, { playing: !!playing, time: Math.max(0, time), updatedAt: Date.now() });
    broadcast(room);
  });
  on('options', 10, d => { if (isHost()) { room.everyoneControls = !!obj(d).everyoneControls; broadcast(room); } });
  on('subtitles', 3, cues => {
    if (!canControl() || !Array.isArray(cues)) return;
    room.subtitles = cues.slice(0, 5000).filter(c => c && Number.isFinite(c.s) && Number.isFinite(c.e)).map(c => ({ s: c.s, e: c.e, t: str(c.t, 300) }));
    broadcast(room);
  });
  on('countdown', 3, () => { if (canControl()) io.to('r:' + room.code).emit('countdown'); });
  on('chat', 15, text => {
    text = str(text, 500);
    if (!member() || !text) return;
    const msg = { from: socket.id, uid: me, name: user.name, text };
    room.chat.push({ msg, user });
    if (room.chat.length > 100) room.chat.shift();
    toRoom(room, user, 'chat', msg);
  });
  on('react', 20, e => { if (member() && ['😂', '😍', '😱', '😢', '👏', '🔥', '🍿'].includes(e)) io.to('r:' + room.code).emit('react', e); });
  on('mic', 20, v => { if (member()) { member().mic = !!v; broadcast(room); } });
  on('signal', 600, d => {
    const { to, data } = obj(d);
    const other = room && typeof to === 'string' && room.users.get(to);
    if (other && !blk(user, other.user)) io.to(to).emit('signal', { from: socket.id, data: obj(data) });
  });
  on('time-sync', 10, (_, ack) => ack(Date.now()));

  /* ---------- الأصدقاء والدردشة الخاصة المشفرة ---------- */
  on('friends', 30, async (_, ack) => {
    const list = await Promise.all(user.friends.map(async f => { const u = await store.getUser(f); return u && !blk(user, u) && { username: f, handle: handleOf(u), av: avOf(u), name: u.name, pub: u.pub, watched: u.watched, online: online(f) }; }));
    const requests = await Promise.all(user.requests.map(async f => { const u = await store.getUser(f); return u && !blk(user, u) && { username: f, handle: handleOf(u), name: u.name, av: avOf(u) }; }));
    ack({ friends: list.filter(Boolean), requests: requests.filter(Boolean) });
  });
  on('friend-add', 5, async (name, ack) => {
    const other = await findByName(name);
    if (other === user) return ack({ error: 'اسم غير صالح' });
    if (other && user.blocked?.includes(other.username)) return ack({ error: 'إنت حاظر هالمستخدم. ارفع الحظر أولاً' });
    // من حظرك يظهر كأنه غير موجود
    if (!other || other.blocked?.includes(me)) return ack({ error: 'ما في مستخدم بهالاسم' });
    name = other.username;
    if (user.friends.includes(name)) return ack({ error: 'صاحبك من قبل' });
    if (user.requests.includes(name)) return accept(other, ack);
    if (!other.requests.includes(me)) {
      if (other.requests.length >= 100) return ack({ error: 'طلباته كتيرة' });
      other.requests.push(me); await store.saveUser(other);
      io.to('u:' + name).emit('social');
    }
    ack({ ok: true, message: 'انبعت الطلب ✅' });
  });
  async function accept(other, ack) {
    if (blk(user, other)) return ack({ error: 'ما في طلب' });
    if (user.friends.length >= 200 || other.friends.length >= 200) return ack({ error: 'قائمة الأصدقاء ممتلئة' });
    user.requests = user.requests.filter(r => r !== other.username);
    other.requests = other.requests.filter(r => r !== me);
    if (!user.friends.includes(other.username)) user.friends.push(other.username);
    if (!other.friends.includes(me)) other.friends.push(me);
    await store.saveUser(user); await store.saveUser(other);
    io.to('u:' + me).to('u:' + other.username).emit('social');
    ack({ ok: true, message: 'صرتوا أصحاب 🎉' });
  }
  on('friend-answer', 20, async (d, ack) => {
    const { username, yes } = obj(d);
    if (!user.requests.includes(username)) return ack({ error: 'ما في طلب' });
    const other = await store.getUser(username);
    if (yes && other) return accept(other, ack);
    user.requests = user.requests.filter(r => r !== username);
    await store.saveUser(user); ack({ ok: true }); socket.emit('social');
  });
  on('dm-send', 15, async (d, ack) => {
    const { to, iv, ct } = obj(d);
    const peer = user.friends.includes(to) && await store.getUser(to);
    if (!peer || blk(user, peer) || !isB64(iv, 16, 16) || !isB64(ct, 20, 6000)) return ack({ error: 'رسالة غير صالحة' });
    const msg = { from: me, to, iv, ct, ts: Date.now() };
    await store.addMessage(msg);
    io.to('u:' + to).to('u:' + me).emit('dm', msg);
    ack({ ok: true });
  });
  on('dm-history', 20, async (name, ack) => {
    const peer = user.friends.includes(name) && await store.getUser(name);
    if (!peer || blk(user, peer)) return ack({ error: 'مش من أصحابك' });
    ack({ messages: await store.history(me, name) });
  });

  socket.on('disconnect', () => { leave(); setTimeout(tellFriends, 500); });
});

process.on('unhandledRejection', e => console.error('unhandled', e));
openStore().then(s => {
  store = s;
  server.listen(PORT, () => console.log(`🎬 سينما البيت على المنفذ ${PORT} — التخزين: ${s.persistent ? 'قاعدة بيانات' : 'مؤقت (ضيف DATABASE_URL)'}`));
}).catch(e => { console.error('تعذر الاتصال بقاعدة البيانات:', e.message); process.exit(1); });
