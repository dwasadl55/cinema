const $ = id => document.getElementById(id);
const socket = io({ autoConnect: false });
const video = $('video'), remote = $('remote');

let myId, room, iceServers = [], offset = 0;
let micStream = null;
let preparing = false;      // أثناء تجهيز ملف أو مشاركة شاشة
let movie = null;           // {out: MediaStream, stop()} عند مشاركة ملف أو شاشة
let loadedKey = '', yt = null, ytReady = false, hls = null, joinedInfo = null;
const peers = new Map();    // id -> {pc, streams, senders, ...}

/* ---------- دخول القاعة والخروج منها ---------- */
async function joinRoom(info) {
  try { iceServers = (await (await fetch('/ice')).json()).iceServers; } catch {}
  return new Promise(done => socket.emit('join', info, res => {
    if (!res.error) { joinedInfo = { code: res.code, password: info.password }; enter(res); }
    done(res);
  }));
}
function enter(res) {
  myId = res.id;
  $('lobby').hidden = true;
  $('theater').hidden = false;
  history.replaceState(null, '', '?room=' + res.code);
  $('messages').textContent = '';
  res.chat.forEach(addMessage);
  syncClock();
  res.peers.forEach(getPeer);
}
function leaveRoom() {
  if (!room && !joinedInfo) return;
  socket.emit('leave', () => {});
  joinedInfo = null; stopMovie(); [...peers.keys()].forEach(dropPeer); meters.clear();
  room = null; closeMic(); loadSource(); $('sub').textContent = '';
  $('theater').hidden = true; $('lobby').hidden = false;
  history.replaceState(null, '', '/');
}

// إعادة الاتصال تلقائياً بعد انقطاع النت
socket.on('disconnect', () => { system('انقطع الاتصال… عم نحاول نرجع'); [...peers.keys()].forEach(dropPeer); stopMovie(); });
socket.on('kicked', () => { leaveRoom(); toast('طلعت من القاعة'); });
socket.io.on('reconnect', () => {
  if (!joinedInfo) return;
  socket.emit('join', joinedInfo, res => {
    if (res.error) { system('القاعة سكّرت'); return leaveRoom(); }
    enter(res);
    socket.emit('mic', !!micStream?.getAudioTracks()[0].enabled);
  });
});

function syncClock() {
  const t0 = Date.now();
  socket.emit('time-sync', server => { offset = server - (t0 + Date.now()) / 2; });
}

/* ---------- حالة القاعة ---------- */
const isHost = () => room?.hostId === myId;
const canControl = () => room && (isHost() || room.everyoneControls);
const source = () => room?.state.source;
const allowed = id => !!room?.users.find(u => u.id === id)?.ticket;
const expectedTime = () => {
  const s = room.state;
  return s.time + (s.playing ? Math.max(0, Date.now() + offset - s.updatedAt) / 1000 : 0);
};

socket.on('room', onRoom);
function onRoom(r) {
  if (!joinedInfo) return;
  if (!room) $('projector').open = r.hostId === myId;
  room = r;
  $('roomCode').textContent = r.code;
  $('roomTitle').textContent = r.title;
  if (movie) {
    const live = source()?.type === 'live' && source().streamId === movie.out.id;
    if (live && !movie.confirmed) {
      movie.confirmed = true;
      socket.emit('playback', { playing: !video.paused, time: video.currentTime });
    } else if (!live && movie.confirmed) stopMovie();
  }
  renderSeats();
  r.users.forEach(u => u.id !== myId && getPeer(u.id));
  if (!preparing && !(movie && !movie.confirmed)) loadSource();
  peers.forEach(routeStreams);
  peers.forEach(sendMovie);
  const ctl = canControl();
  for (const id of ['link', 'load', 'file', 'share', 'subs', 'countdown', 'stop']) $(id).disabled = !ctl;
  $('everyoneLabel').hidden = !isHost();
  $('everyone').checked = r.everyoneControls;
  const synced = ['url', 'youtube'].includes(source()?.type);
  $('play').disabled = $('seek').disabled = !(ctl && synced);
  applyPlayback();
}

function renderSeats() {
  $('seats').replaceChildren(...room.users.map(u => {
    const seat = el('div', 'seat'); seat.dataset.id = u.id;
    if (u.id !== myId) { seat.title = 'البروفايل'; seat.onclick = () => openProfile(u.uid); }
    const label = el('div');
    label.append(u.id === room.hostId ? '👑' : '', el('bdi', '', u.name), u.mic ? ' 🎙️' : ' 🔇');
    seat.append(avatar(u.uid, u.name, u.av), label);
    return seat;
  }));
}
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; }

/* ---------- تحميل الفيلم ---------- */
function loadSource() {
  const s = source();
  const key = s ? [s.type, s.id || s.url || s.streamId, s.owner || ''].join('|') : '';
  if (key === loadedKey) return;
  loadedKey = key;
  const mine = s?.type === 'live' && s.owner === myId;

  hls?.destroy(); hls = null;
  if (yt) { yt.destroy(); yt = null; ytReady = false; }
  $('ytWrap').textContent = '';
  if (!mine) { video.pause(); video.removeAttribute('src'); video.srcObject = null; video.load(); video.controls = false; }
  video.hidden = !(s?.type === 'url' || mine);
  remote.hidden = !(s?.type === 'live' && !mine);
  if (remote.hidden) remote.srcObject = null;
  $('idle').hidden = !!s && s.type !== 'locked';
  $('screen').classList.toggle('open', !!s && s.type !== 'locked');
  $('gate').hidden = s?.type !== 'locked';
  // لا نخفي الزر إذا كان صوت أحد الحضور ما زال محجوباً
  $('unblock').hidden = ![...document.querySelectorAll('audio')].some(a => a.srcObject && a.paused);
  if (!s) return;
  mediaInfo();

  if (s.type === 'url') {
    if (/\.m3u8($|\?)/i.test(s.url) && !video.canPlayType('application/vnd.apple.mpegurl')) loadHls(s.url);
    else video.src = s.url;
    video.muted = false; video.volume = $('volume').value / 100;
    video.onerror = () => system('تعذّر تشغيل الرابط. لازم يكون رابط فيديو مباشر (mp4 / webm / m3u8).');
  }
  if (s.type === 'youtube') loadYouTube(s.id);
}

function script(src) {
  return new Promise((ok, fail) => { const s = el('script'); s.src = src; s.onload = ok; s.onerror = fail; document.head.append(s); });
}
async function loadHls(url) {
  const key = loadedKey;
  if (!window.Hls) await script('/vendor/hls.js');
  if (key !== loadedKey) return;
  hls = new Hls(); hls.loadSource(url); hls.attachMedia(video);
}
let ytApi;
async function loadYouTube(id) {
  const key = loadedKey;
  ytApi ||= new Promise((ok, fail) => { window.onYouTubeIframeAPIReady = ok; script('https://www.youtube.com/iframe_api').catch(fail); });
  await ytApi;
  if (key !== loadedKey) return;
  const holder = el('div'); $('ytWrap').append(holder);
  const player = new YT.Player(holder, {
    videoId: id,
    playerVars: { controls: 0, disablekb: 1, playsinline: 1, rel: 0 },
    events: {
      onReady: () => { if (yt !== player) return; ytReady = true; player.setVolume(+$('volume').value); applyPlayback(); },
      onError: () => system('هذا الفيديو صاحبه مانع تشغيله خارج يوتيوب، جرّب غيره.'),
    },
  });
  yt = player;
}

/* ---------- المزامنة ---------- */
const player = () => {
  if (preparing || movie) return null;
  if (source()?.type === 'url') return {
    time: () => video.currentTime, duration: () => video.duration || 0, paused: () => video.paused,
    seek: t => { video.currentTime = t; },
    play: () => video.play().catch(e => { if (e.name === 'NotAllowedError') $('unblock').hidden = false; }),
    pause: () => video.pause(),
  };
  if (source()?.type === 'youtube' && ytReady) return {
    time: () => yt.getCurrentTime(), duration: () => yt.getDuration(),
    paused: () => ![1, 3].includes(yt.getPlayerState()),
    seek: t => yt.seekTo(t, true), play: () => yt.playVideo(), pause: () => yt.pauseVideo(),
  };
  return null;
};

function applyPlayback() {
  const p = player();
  if (!p) return;
  const want = expectedTime(), dur = p.duration();
  const ended = dur && want >= dur - 0.5;
  if (Math.abs(p.time() - want) > (room.state.playing ? 1.5 : 0.4) && !ended) p.seek(want);
  if (room.state.playing && !ended) { if (p.paused()) p.play(); }
  else if (!p.paused()) p.pause();
}
video.addEventListener('loadedmetadata', () => room && applyPlayback());
setInterval(() => {
  if (!room) return;
  applyPlayback();
  const p = player();
  const local = source()?.type === 'live' && source().owner === myId;
  const t = p ? p.time() : local ? video.currentTime : 0;
  const d = p ? p.duration() : 0;
  if (document.activeElement !== $('seek')) $('seek').value = d ? t / d * 1000 : 0;
  $('clock').textContent = fmt(t) + (d && isFinite(d) ? ' / ' + fmt(d) : '');
  $('play').textContent = room.state.playing ? '⏸' : '▶';
}, 500);
setInterval(() => room && syncClock(), 30000);
setInterval(() => {
  if (!room) return;
  // صاحب الملف يشغّله من مشغّله، فنأخذ توقيته للترجمة
  const s = source();
  // في البث المباشر صاحب الملف يرسل توقيته للسيرفر
  const t = s?.type === 'live' ? (s.owner === myId ? video.currentTime : expectedTime()) : player()?.time();
  const cue = t != null && room.subtitles?.find(c => t >= c.s && t <= c.e);
  $('sub').textContent = cue ? cue.t : '';
}, 200);
function fmt(s) {
  s = Math.floor(s || 0);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
}

$('play').onclick = () => {
  const p = player(); if (!p) return;
  const playing = !room.state.playing;
  const time = p.duration() && p.time() >= p.duration() - 0.5 ? 0 : p.time();
  socket.emit('playback', { playing, time });
  playing ? p.play() : p.pause();   // ضمن ضغطة المستخدم (مهم للآيفون)
};
$('seek').onchange = () => {
  const p = player(); if (!p || !p.duration()) return;
  socket.emit('playback', { playing: room.state.playing, time: $('seek').value / 1000 * p.duration() });
  $('seek').blur();
};
for (const ev of ['play', 'pause', 'seeked']) video.addEventListener(ev, () => {
  if (source()?.type === 'live' && source().owner === myId)
    socket.emit('playback', { playing: !video.paused, time: video.currentTime });
});
$('unblock').onclick = () => {
  $('unblock').hidden = true;
  if (!remote.hidden) remote.play(); else player()?.play();
  document.querySelectorAll('audio').forEach(a => a.play().catch(() => {}));
};
$('volume').oninput = () => {
  const v = +$('volume').value;
  remote.volume = v / 100;
  if (source()?.type === 'url') video.volume = v / 100;
  if (ytReady) yt.setVolume(v);
};
$('full').onclick = () => {
  if (document.fullscreenElement) return document.exitFullscreen();
  const screen = $('screen');
  if (screen.requestFullscreen) screen.requestFullscreen();
  else (remote.hidden ? video : remote).webkitEnterFullscreen?.();
};

/* ---------- غرفة العرض ---------- */
function youtubeId(url) {
  return url.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/))([\w-]{11})/)?.[1];
}
$('load').onclick = () => {
  const url = $('link').value.trim();
  const id = youtubeId(url);
  if (!id && !/^https?:\/\//i.test(url)) return system('الصق رابط صحيح يبدأ بـ http');
  stopMovie();
  socket.emit('source', id ? { type: 'youtube', id } : { type: 'url', url });
  $('link').value = '';
};
$('stop').onclick = () => { stopMovie(); socket.emit('source', null); };

$('file').onchange = async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  if (!(video.captureStream || video.mozCaptureStream)) return system('متصفحك ما بيدعم بث الملفات. استعمل Chrome على كمبيوتر.');
  stopMovie();
  preparing = true;
  if (yt) { yt.destroy(); yt = null; ytReady = false; $('ytWrap').textContent = ''; }
  const url = URL.createObjectURL(file);
  hls?.destroy(); hls = null;
  video.src = url; video.controls = true; video.hidden = false; video.volume = 1;
  video.onerror = () => { system('المتصفح ما قدر يقرأ هالملف. جرّب MP4 (H.264 + AAC).'); preparing = false; loadedKey = 'x'; stopMovie(); socket.emit('source', null); };
  await new Promise(ok => video.addEventListener('loadedmetadata', ok, { once: true }));
  const captured = video.captureStream ? video.captureStream() : video.mozCaptureStream();
  startMovie(captured, () => { captured.onaddtrack = captured.onremovetrack = null; video.onplaying = null; URL.revokeObjectURL(url); });
  captured.onaddtrack = captured.onremovetrack = updateMovie;
  video.onplaying = updateMovie;
  video.play().catch(() => {});
};

$('share').onclick = async () => {
  if (!navigator.mediaDevices?.getDisplayMedia) return system('مشاركة الشاشة غير مدعومة على هذا الجهاز. استعمل كمبيوتر.');
  let display;
  try { display = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: { echoCancellation: false, noiseSuppression: false } }); }
  catch { return; }
  stopMovie();
  hls?.destroy(); hls = null;
  video.removeAttribute('src'); video.controls = false;
  video.srcObject = display; video.muted = true; video.hidden = false; video.play();
  startMovie(display, () => { display.getTracks().forEach(t => t.stop()); video.srcObject = null; video.muted = false; });
  display.getVideoTracks()[0].onended = () => { stopMovie(); socket.emit('source', null); };
  if (!display.getAudioTracks().length) system('انتبه: ما في صوت. اختر "تبويب" وفعّل خيار مشاركة الصوت.');
};

function startMovie(input, cleanup) {
  const out = new MediaStream();
  preparing = false;
  movie = { input, out, stop: cleanup, confirmed: false };
  updateMovie();
  // نحدّث المفتاح مسبقاً حتى لا يمسح loadSource المشغّل المحلي
  loadedKey = ['live', out.id, myId].join('|');
  if (yt) { yt.destroy(); yt = null; ytReady = false; $('ytWrap').textContent = ''; }
  remote.hidden = true; remote.srcObject = null;
  $('idle').hidden = true; $('screen').classList.add('open');
  socket.emit('source', { type: 'live', streamId: out.id });
}
function updateMovie() {
  if (!movie) return;
  const now = movie.input.getTracks().filter(t => t.readyState === 'live');
  movie.out.getTracks().forEach(t => !now.includes(t) && movie.out.removeTrack(t));
  now.forEach(t => !movie.out.getTracks().includes(t) && movie.out.addTrack(t));
  peers.forEach(sendMovie);
}
function stopMovie() {
  if (!movie) return;
  const m = movie; movie = null;
  m.stop();
  video.controls = false;
  peers.forEach(sendMovie);
}

$('subs').onchange = async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  if (!source()) return system('اختر الفيلم أولاً وبعدين الترجمة');
  const bytes = await file.arrayBuffer();
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { text = new TextDecoder('windows-1256').decode(bytes); }   // ترجمات عربية قديمة
  const cues = parseSubs(text);
  if (!cues.length) return system('ما قدرت أقرأ ملف الترجمة');
  socket.emit('subtitles', cues);
  system(`تحمّلت الترجمة (${cues.length} سطر)`);
};
function parseSubs(text) {
  const sec = t => t.replace(',', '.').split(':').reduce((a, n) => a * 60 + parseFloat(n), 0);
  return text.replace(/\r/g, '').split(/\n\s*\n/).flatMap(block => {
    const lines = block.split('\n');
    const i = lines.findIndex(l => l.includes('-->'));
    if (i < 0) return [];
    const [s, e] = lines[i].split('-->').map(x => sec(x.trim().split(/\s+/)[0]));
    const t = lines.slice(i + 1).join('\n').replace(/<[^>]*>|\{[^}]*\}/g, '').trim();
    return t ? [{ s, e, t }] : [];
  });
}
$('everyone').onchange = e => socket.emit('options', { everyoneControls: e.target.checked });

/* ---------- WebRTC: صوت + بث الفيلم ---------- */
function getPeer(id) {
  if (peers.has(id)) return peers.get(id);
  const pc = new RTCPeerConnection({ iceServers });
  const p = { id, pc, streams: new Map(), movieSenders: [], making: false, ignore: false, polite: myId < id, audio: el('audio'), queue: Promise.resolve() };
  p.audio.autoplay = true; $('audios').append(p.audio);
  peers.set(id, p);
  p.micSender = null;
  const send = data => socket.emit('signal', { to: id, data });
  pc.onnegotiationneeded = async () => {
    try { p.making = true; await pc.setLocalDescription(); send({ description: pc.localDescription }); }
    catch (e) { console.warn(e); }
    finally { p.making = false; }
  };
  pc.onicecandidate = e => e.candidate && send({ candidate: e.candidate });
  pc.oniceconnectionstatechange = () => {
    const state = pc.iceConnectionState;
    clearTimeout(p.retry);
    if (state === 'failed') { pc.restartIce(); system('مشكلة اتصال صوت/بث مع أحد الحضور (قد تحتاج TURN)'); }
    // انقطاع مؤقت: نعطيه مهلة ثم نعيد التفاوض
    if (state === 'disconnected') p.retry = setTimeout(() => pc.iceConnectionState === 'disconnected' && pc.restartIce(), 4000);
  };
  pc.ontrack = e => {
    const stream = e.streams[0]; if (!stream) return;
    p.streams.set(stream.id, stream);
    stream.onaddtrack = stream.onremovetrack = () => routeStreams(p);
    routeStreams(p);
  };
  addMic(p);
  sendMovie(p);
  return p;
}

function routeStreams(p) {
  const s = source();
  for (const [sid, stream] of p.streams) {
    const isMovie = s?.type === 'live' && s.streamId === sid && s.owner === p.id;
    if (isMovie) {
      if (remote.srcObject !== stream) { remote.srcObject = stream; playRemote(); }
    } else if (p.micId === sid && p.voiceId !== sid) {
      attachVoice(p, stream);
    }
  }
}
function playRemote() {
  remote.volume = +$('volume').value / 100;
  remote.play().catch(e => { if (e.name === 'NotAllowedError') $('unblock').hidden = false; });
}
function attachVoice(p, stream) {
  p.voiceId = stream.id;
  p.audio.srcObject = stream;
  p.audio.play().catch(() => { $('unblock').hidden = false; });
  watchVoice(p.id, stream);
}

function sendMovie(p) {
  const tracks = movie && allowed(p.id) ? movie.out.getTracks() : [];
  p.movieSenders = p.movieSenders.filter(s => {
    if (tracks.includes(s.track)) return true;
    p.pc.removeTrack(s); return false;
  });
  for (const t of tracks) {
    if (p.movieSenders.some(s => s.track === t)) continue;
    const sender = p.pc.addTrack(t, movie.out);
    p.movieSenders.push(sender);
    if (t.kind === 'video') {
      const params = sender.getParameters();
      if (params.encodings?.length) { params.encodings[0].maxBitrate = 2_500_000; sender.setParameters(params).catch(() => {}); }
    }
  }
}

socket.on('signal', ({ from, data }) => {
  const p = getPeer(from);
  // نعالج الرسائل بالترتيب
  p.queue = p.queue.then(() => onSignal(p, data)).catch(e => console.warn(e));
});
async function onSignal(p, { description, candidate, mic }) {
  if (mic) { p.micId = mic; return routeStreams(p); }
  const pc = p.pc;
  if (description) {
    const collision = description.type === 'offer' && (p.making || pc.signalingState !== 'stable');
    p.ignore = !p.polite && collision;
    if (p.ignore) return;
    await pc.setRemoteDescription(description);
    if (description.type === 'offer') {
      await pc.setLocalDescription();
      socket.emit('signal', { to: p.id, data: { description: pc.localDescription } });
    }
  } else if (candidate) {
    try { await pc.addIceCandidate(candidate); } catch (e) { if (!p.ignore) throw e; }
  }
}
function dropPeer(id) {
  const p = peers.get(id); if (!p) return;
  clearTimeout(p.retry);
  p.pc.close(); p.audio.srcObject = null; p.audio.remove(); peers.delete(id); meters.delete(id);
}
socket.on('peer-left', dropPeer);

/* ---------- المايك ---------- */
const announceMic = id => micStream && socket.emit('signal', { to: id, data: { mic: micStream.id } });
function addMic(p) {
  if (!micStream) return;
  announceMic(p.id);
  p.micSender = p.pc.addTrack(micStream.getAudioTracks()[0], micStream);
}
function micButton() {
  const track = micStream?.getAudioTracks()[0];
  const on = !!track && track.enabled;
  $('mic').textContent = !track ? '🎙️ شغّل المايك' : on ? '🎙️ المايك شغال' : '🔇 المايك مكتوم';
  $('mic').classList.toggle('on', on);
  if (room) socket.emit('mic', on);
}
// يوقف المايك وينظّف كل ما يتعلق فيه
function closeMic() {
  const stream = micStream; micStream = null;
  stream?.getTracks().forEach(t => { t.onended = null; t.stop(); });
  peers.forEach(p => { if (p.micSender && p.pc.signalingState !== 'closed') p.pc.removeTrack(p.micSender); p.micSender = null; });
  meters.delete(myId);
  micButton();
}
const micErrors = {
  NotAllowedError: 'المايك مرفوض. من قفل العنوان 🔒 فعّل إذن المايكروفون وجرّب مرة تانية.',
  NotFoundError: 'ما لقيت مايك على هالجهاز.',
  NotReadableError: 'المايك مشغول بتطبيق تاني (مكالمة مثلاً). سكّره وجرّب.',
};
let micBusy = false;
$('mic').onclick = async () => {
  if (micStream) {
    const t = micStream.getAudioTracks()[0]; t.enabled = !t.enabled;
    return micButton();
  }
  if (micBusy) return;
  if (!navigator.mediaDevices?.getUserMedia) return system('هالمتصفح ما بيسمح بالمايك. افتح الرابط بمتصفح Chrome، مش من داخل واتساب أو إنستغرام.');
  micBusy = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (!room) { stream.getTracks().forEach(t => t.stop()); return; }   // طلعت قبل ما توافق على الإذن
    micStream = stream;
    stream.getAudioTracks()[0].onended = () => { closeMic(); system('توقف المايك. اضغط "شغّل المايك" لترجّعه.'); };
    peers.forEach(addMic);
    watchVoice(myId, stream);
    micButton();
  } catch (e) {
    system(micErrors[e.name] || 'ما قدرت أشغّل المايك. افتح الرابط بمتصفح Chrome وجرّب.');
  } finally { micBusy = false; }
};
// بعد الرجوع من الخلفية نعيد تشغيل الأصوات
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !room) return;
  audioCtx?.resume();
  document.querySelectorAll('audio').forEach(a => a.srcObject && a.paused && a.play().catch(() => { $('unblock').hidden = false; }));
});
// إضاءة كرسي المتكلم
let audioCtx;
document.addEventListener('click', () => audioCtx?.resume());
const meters = new Map();
function watchVoice(id, stream) {
  try {
    audioCtx ||= new AudioContext();
    const analyser = audioCtx.createAnalyser(); analyser.fftSize = 256;
    audioCtx.createMediaStreamSource(stream).connect(analyser);
    meters.set(id, analyser);
  } catch {}
}
setInterval(() => {
  const buf = new Uint8Array(128);
  meters.forEach((a, id) => {
    a.getByteFrequencyData(buf);
    const loud = buf.reduce((x, y) => x + y, 0) / buf.length > 18;
    document.querySelector(`.seat[data-id="${CSS.escape(id)}"]`)?.classList.toggle('talking', loud);
  });
}, 200);

/* ---------- الدردشة والتفاعلات ---------- */
function addMessage({ uid, name, text }) {
  const p = el('p'), who = el('b', 'who'), body = el('bdi', '', text);
  who.append(el('bdi', '', name), ':');
  who.onclick = () => openProfile(uid);
  p.append(who, ' ', body);
  $('messages').append(p); $('messages').scrollTop = 1e9;
}
function system(text) { $('messages').append(el('p', 'sys', text)); $('messages').scrollTop = 1e9; }
socket.on('system', system);
socket.on('chat', m => {
  addMessage(m);
  const t = el('div'); t.append(el('bdi', '', m.name), ': ', el('bdi', '', m.text));
  $('toast').append(t); setTimeout(() => t.remove(), 5000);
});
$('chatForm').onsubmit = e => {
  e.preventDefault();
  if ($('msg').value.trim()) socket.emit('chat', $('msg').value);
  $('msg').value = '';
};
for (const emoji of ['😂', '😍', '😱', '😢', '👏', '🔥', '🍿']) {
  const b = el('button', '', emoji);
  b.onclick = () => socket.emit('react', emoji);
  $('reactions').append(b);
}
socket.on('react', emoji => {
  const s = el('span', '', emoji); s.style.left = 5 + Math.random() * 85 + '%';
  $('floating').append(s); setTimeout(() => s.remove(), 2500);
});
$('countdown').onclick = () => socket.emit('countdown');
socket.on('countdown', () => {
  let n = 5;
  $('count').textContent = n;
  const timer = setInterval(() => {
    $('count').textContent = --n || '🎬';
    if (n < 0) {
      clearInterval(timer); $('count').textContent = '';
      if (isHost() && player()) socket.emit('playback', { playing: true, time: player().time() });
      if (source()?.owner === myId) video.play().catch(() => {});
    }
  }, 1000);
});
$('lights').onclick = () => {
  const dark = document.body.classList.toggle('dark');
  $('lights').textContent = dark ? '💡 ضوّي' : '💡 طفّي الضو';
};
const share = async url => {
  if (navigator.share) return navigator.share({ title: 'سينما البيت 🍿', url }).catch(() => {});
  try { await navigator.clipboard.writeText(url); toast('انتسخ الرابط ✅'); } catch { toast(url); }
};
$('invite').onclick = () => share(`${inviteLink()}&room=${room.code}`);
$('leave').onclick = leaveRoom;
$('buy').onclick = () => socket.emit('ticket', res => res.error && toast(res.error));

/* ---------- العمل بالخلفية ---------- */
function mediaInfo() {
  if (!('mediaSession' in navigator) || !room) return;
  navigator.mediaSession.metadata = new MediaMetadata({ title: room.title, artist: 'سينما البيت', artwork: [{ src: '/icon-512.png', sizes: '512x512', type: 'image/png' }] });
}
remote.autoPictureInPicture = video.autoPictureInPicture = true;
$('pip').onclick = async () => {
  const v = remote.hidden ? video : remote;
  if (source()?.type === 'youtube') return toast('ليوتيوب: كبّر الشاشة ⛶ وبعدين اطلع من التطبيق');
  try { await (document.pictureInPictureElement ? document.exitPictureInPicture() : v.requestPictureInPicture()); }
  catch { toast('النافذة العائمة بدها فيلم شغال ومتصفح بيدعمها'); }
};
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
