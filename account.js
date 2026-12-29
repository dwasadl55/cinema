// الحساب، الأصدقاء، والدردشة المشفرة من الطرف للطرف
let me = null, privateKey = null, friends = [], dmWith = null;
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const curve = { name: 'ECDH', namedCurve: 'P-256' };

let toastTimer;
function toast(text) {
  $('notice').textContent = text; $('notice').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('notice').hidden = true; }, 3500);
}
async function api(path, body) {
  const res = await fetch('/api/' + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'صار خطأ');
  return data;
}

/* ---------- مفاتيح التشفير: تُشتق من كلمة السر داخل المتصفح ---------- */
async function derive(username, password) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt: enc.encode('cinema:' + username) }, base, 512);
  return {
    authKey: b64(bits.slice(0, 32)),
    wrapKey: await crypto.subtle.importKey('raw', bits.slice(32), 'AES-GCM', false, ['encrypt', 'decrypt']),
  };
}
function keyStore(mode, fn) {
  return new Promise((ok, no) => {
    const open = indexedDB.open('cinema', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onerror = () => no(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('keys', mode), req = fn(tx.objectStore('keys'));
      tx.oncomplete = () => { open.result.close(); ok(req.result); };
      tx.onerror = () => no(tx.error);
    };
  });
}
async function unwrap(wrapped, wrapKey) {
  const bytes = unb64(wrapped);
  const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, wrapKey, bytes.slice(12));
  return crypto.subtle.importKey('pkcs8', raw, curve, false, ['deriveKey']);   // غير قابل للتصدير
}

let registering = false;
// نحفظ اسم الداعي من الرابط حتى إنشاء الحساب
try { const r = new URLSearchParams(location.search).get('ref'); if (r) localStorage.setItem('ref', r.toLowerCase()); } catch {}
function invitedBy() { try { return localStorage.getItem('ref') || ''; } catch { return ''; } }
const inviteLink = () => `${location.origin}/?ref=${me.handle}`;
// يعزل @الاسم عن اتجاه الكتابة العربي
const at = handle => '\u2066@' + handle + '\u2069';
function avatar(id, name, v) {
  const box = el('i', 'av', [...(name || '?')][0]);
  if (v) {
    const img = el('img'); img.alt = ''; img.src = `/api/avatar/${id}?v=${v}`;
    img.onerror = () => img.remove();
    box.append(img);
  }
  return box;
}
$('switchMode').onclick = () => {
  registering = !registering;
  $('displayName').hidden = !registering;
  $('authBtn').textContent = registering ? '🎟️ إنشاء الحساب' : 'دخول';
  $('switchMode').textContent = registering ? 'عندي حساب' : 'ما عندي حساب — إنشاء حساب';
  $('authNote').hidden = !registering;
};
$('authForm').onsubmit = async e => {
  e.preventDefault();
  const username = $('username').value.trim().toLowerCase(), password = $('pass').value;
  $('error').textContent = '';
  if (password.length < 8) return void ($('error').textContent = 'كلمة السر 8 أحرف على الأقل');
  $('authBtn').disabled = true;
  try {
    // بعد تغيير @الاسم يبقى معرّف الحساب الأصلي هو المستخدم في التشفير
    const id = registering ? username : (await api('prelogin', { username })).id;
    const { authKey, wrapKey } = await derive(id, password);
    let data;
    if (registering) {
      const pair = await crypto.subtle.generateKey(curve, true, ['deriveKey']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, await crypto.subtle.exportKey('pkcs8', pair.privateKey));
      data = await api('register', {
        username, authKey, ref: invitedBy(), name: $('displayName').value.trim() || username,
        pub: b64(await crypto.subtle.exportKey('raw', pair.publicKey)),
        wrapped: b64(new Uint8Array([...iv, ...new Uint8Array(sealed)])),
      });
    } else data = await api('login', { username: id, authKey });
    privateKey = await unwrap(data.wrapped, wrapKey);
    await keyStore('readwrite', s => s.put(privateKey, data.username));
    $('pass').value = '';
    signedIn(data);
  } catch (err) { $('error').textContent = err.message; }
  $('authBtn').disabled = false;
};

function signedIn(data) {
  setMe(data);
  $('auth').hidden = true; $('home').hidden = false;
  $('volatile').hidden = data.persistent;
  socket.connect();
}
function setMe(data) {
  me = data;
  $('coins').textContent = data.coins;
  $('free').textContent = data.freeLeft;
  $('hello').textContent = data.name;
  $('pName').value = data.name;
  $('pUser').textContent = '@' + data.handle;
  $('pHandle').value = data.handle; $('handleNote').textContent = '';
  $('pAvatar').replaceChildren(avatar(data.username, data.name, data.av));
  $('noAvatar').hidden = !data.av;
  $('appLink').textContent = inviteLink();
  $('pWatched').textContent = data.watched;
  $('pCoins').textContent = data.coins;
  $('refInfo').textContent = `شارك رابطك: +${data.refBonus} سينسر عن كل صاحب جديد بيحضر أول فيلم (${data.refCount} من ${data.refMax})`;
  $('pFree').textContent = data.freeLeft + ' من 4' + (data.freeResetAt ? ` — بتتجدد ${new Date(data.freeResetAt).toLocaleString('ar-LB', { weekday: 'long', hour: 'numeric', minute: '2-digit' })}` : '');
  $('buy').textContent = data.freeLeft ? `🎟️ ادخل العرض (مجاني — باقي ${data.freeLeft})` : `🎟️ ادخل العرض (${data.filmCost} سينسر)`;
}
const reloadMe = async () => { try { setMe(await api('me')); } catch {} };

socket.on('connect', async () => {
  loadRooms(); loadFriends();
  const code = new URLSearchParams(location.search).get('room');
  if (code && !joinedInfo) enterCode(code);
});
socket.on('connect_error', e => { if (e.message === 'auth') location.reload(); });

/* ---------- القاعات ---------- */
async function enterCode(code, password = '') {
  const res = await joinRoom({ code, password });
  if (res.needPassword) {
    $('code').value = code; showTab('rooms'); $('password').focus();
    toast(password ? res.error : 'اكتب كلمة سر القاعة واضغط دخول');
  } else if (res.error) toast(res.error);
}
$('join').onclick = () => enterCode($('code').value.trim(), $('password').value);
$('create').onclick = async () => {
  const res = await joinRoom({ create: true, title: $('title').value, isPublic: $('isPublic').checked, password: $('password').value });
  if (res.error) toast(res.error);
};
function loadRooms() {
  if (!socket.connected || $('home').hidden || $('lobby').hidden) return;
  socket.emit('rooms', res => {
    if (!res.rooms) return;
    $('rooms').replaceChildren(...res.rooms.map(r => {
      const row = el('button', 'item');
      const title = el('b'), info = el('span');
      title.append(r.locked ? '🔒 ' : '🎬 ', el('bdi', '', r.title));
      info.append(el('bdi', '', r.host), ' • ', el('bdi', '', `${r.count}/10`), ` 👥${r.showing ? ' • عم يعرض' : ''}`);
      row.append(title, info);
      row.onclick = () => enterCode(r.code);
      return row;
    }));
    if (!res.rooms.length) $('rooms').append(el('p', 'muted', 'ما في قاعات عامة هلق. افتح أول قاعة!'));
  });
}
setInterval(loadRooms, 8000);

/* ---------- الأصدقاء ---------- */
function loadFriends() {
  socket.emit('friends', res => {
    if (!res.friends) return;
    friends = res.friends;
    $('badge').textContent = res.requests.length || '';
    $('requests').replaceChildren(...res.requests.map(r => {
      const row = el('div', 'item'), yes = el('button', 'gold', 'قبول'), no = el('button', '', 'رفض');
      yes.onclick = () => socket.emit('friend-answer', { username: r.username, yes: true }, x => toast(x.message || x.error || 'تم'));
      no.onclick = () => socket.emit('friend-answer', { username: r.username, yes: false }, () => {});
      row.append(person(r, 'بدو يضيفك'), yes, no);
      return row;
    }));
    for (const list of [$('friendList'), $('sheetList')]) {
      list.replaceChildren(...friends.map(f => {
        const row = el('div', 'item'), dm = el('button', '', '💬');
        dm.title = 'رسالة خاصة'; dm.onclick = () => openDm(f);
        row.append(person(f, `🎬 ${f.watched}`, f.online), dm);
        return row;
      }));
      if (!friends.length) list.append(el('p', 'muted', 'لسا ما عندك أصحاب. ضيفهم باسم المستخدم.'));
    }
  });
}
// صورة + اسم + @معرّف، والضغط يفتح البروفايل
function person(u, extra, online) {
  const box = el('button', 'person'), text = el('span'), name = el('b'), line = el('small');
  if (online !== undefined) name.append(online ? '🟢 ' : '⚪ ');
  name.append(el('bdi', '', u.name));
  const handle = el('bdi', '', '@' + u.handle); handle.dir = 'ltr';
  line.append(handle, ' • ', el('bdi', '', extra));
  text.append(name, line);
  box.append(avatar(u.username, u.name, u.av), text);
  box.onclick = () => openProfile(u.username);
  return box;
}
socket.on('social', () => { loadFriends(); reloadMe(); });

/* ---------- بروفايل المستخدمين والحظر ---------- */
let shown = null;
async function openProfile(id) {
  if (!id || id === me.username) return;
  let p;
  try { p = await api('profile/' + encodeURIComponent(id)); } catch (e) { return toast(e.message); }
  shown = p;
  $('uAvatar').replaceChildren(avatar(p.id, p.name, p.av));
  $('uName').textContent = p.name;
  $('uHandle').textContent = '@' + p.handle;
  $('uWatched').textContent = p.watched;
  $('uAdd').hidden = p.blockedByMe || p.friend || p.sent;
  $('uAdd').textContent = p.incoming ? '✅ قبول طلب الصداقة' : '➕ إضافة صديق';
  $('uDm').hidden = !p.friend;
  $('uNote').textContent = p.blockedByMe ? 'إنت حاظر هالمستخدم' : p.friend ? 'صاحبك ✅' : p.sent ? 'طلبك بانتظار الرد' : '';
  $('uBlock').textContent = p.blockedByMe ? 'رفع الحظر' : '🚫 حظر';
  $('profile').hidden = false;
}
$('profileClose').onclick = () => { $('profile').hidden = true; };
$('uAdd').onclick = () => socket.emit('friend-add', shown.handle, r => { toast(r.message || r.error); openProfile(shown.id); });
$('uDm').onclick = () => {
  const friend = friends.find(f => f.username === shown.id);
  if (!friend) return;
  $('profile').hidden = true; openDm(friend);
};
$('uBlock').onclick = async () => {
  const blocking = !shown.blockedByMe;
  if (blocking && !confirm(`تحظر ${shown.name}؟ بتنشال الصداقة وما عاد يقدر يراسلك أو يضيفك.`)) return;
  try {
    await api(blocking ? 'block' : 'unblock', { id: shown.id });
    toast(blocking ? 'انحظر ✅' : 'انرفع الحظر ✅');
    if (blocking && dmWith?.username === shown.id) { $('dm').hidden = true; dmWith = null; }
    $('profile').hidden = true;
    loadFriends(); loadBlocked(); loadRooms();
  } catch (e) { toast(e.message); }
};
async function loadBlocked() {
  try {
    const { blocked } = await api('blocked');
    $('blockedList').replaceChildren(...blocked.map(u => {
      const row = el('div', 'item'), who = el('span'), handle = el('bdi', '', '@' + u.handle), undo = el('button', '', 'رفع الحظر');
      handle.dir = 'ltr';
      who.append(el('bdi', '', u.name), ' ', handle);
      undo.onclick = async () => { try { await api('unblock', { id: u.id }); toast('انرفع الحظر ✅'); loadBlocked(); } catch (e) { toast(e.message); } };
      row.append(who, undo);
      return row;
    }));
    if (!blocked.length) $('blockedList').append(el('p', 'muted', 'ما في حدا محظور'));
  } catch {}
}

/* ---------- تغيير @الاسم والصورة ---------- */
let checkTimer;
function checkName(input, note, own) {
  clearTimeout(checkTimer);
  const name = input.value.trim().toLowerCase();
  note.textContent = ''; note.className = 'hint';
  if (!name || name === own) return;
  checkTimer = setTimeout(async () => {
    try {
      const r = await api('available?u=' + encodeURIComponent(name));
      if (input.value.trim().toLowerCase() !== name) return;
      note.textContent = r.available ? '✅ الاسم متاح' : r.reason === 'format' ? '3-20 حرف إنكليزي أو رقم أو _' : '❌ اسم المستخدم مأخوذ';
      note.classList.add(r.available ? 'good' : 'bad');
    } catch {}
  }, 400);
}
$('pHandle').oninput = () => checkName($('pHandle'), $('handleNote'), me.handle);
$('username').oninput = () => { if (registering) checkName($('username'), $('userNote')); else $('userNote').textContent = ''; };
$('saveHandle').onclick = async () => { try { setMe(await api('handle', { handle: $('pHandle').value })); toast('انحفظ ✅'); } catch (e) { toast(e.message); } };
$('avatarFile').onchange = async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  try {
    const bitmap = await createImageBitmap(file), side = Math.min(bitmap.width, bitmap.height);
    const canvas = el('canvas'); canvas.width = canvas.height = 128;
    canvas.getContext('2d').drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 128, 128);
    setMe(await api('avatar', { image: canvas.toDataURL('image/jpeg', 0.82).split(',')[1] }));
    toast('تغيرت الصورة ✅');
  } catch (err) { toast(err.message || 'ما قدرت أقرأ الصورة'); }
};
$('noAvatar').onclick = async () => { try { setMe(await api('avatar', { image: null })); } catch (e) { toast(e.message); } };
$('addForm').onsubmit = e => {
  e.preventDefault();
  socket.emit('friend-add', $('friendName').value.trim(), r => { toast(r.message || r.error); if (r.ok) $('friendName').value = ''; });
};

/* ---------- الدردشة الخاصة المشفرة ---------- */
async function openDm(friend) {
  const pub = await crypto.subtle.importKey('raw', unb64(friend.pub), curve, false, []);
  const key = await crypto.subtle.deriveKey({ name: 'ECDH', public: pub }, privateKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  // رمز الأمان: لازم يطلع نفسه عند الطرفين
  const mine = [me.pub, friend.pub].sort().join('|');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(mine)));
  const code = [0, 1, 2, 3].map(i => String((digest[i * 2] << 8) | digest[i * 2 + 1]).padStart(5, '0')).join(' ');
  dmWith = { ...friend, key, seen: new Set() };
  $('dmName').textContent = friend.name;
  $('safety').textContent = code;
  $('dmMessages').textContent = '';
  $('sheet').hidden = true; $('dm').hidden = false;
  socket.emit('dm-history', friend.username, async res => { for (const m of res.messages || []) await showDm(m); });
}
let dmQueue = Promise.resolve();
function showDm(m) {
  const chat = dmWith;
  return (dmQueue = dmQueue.then(async () => {
    if (!chat || chat !== dmWith || chat.seen.has(m.iv)) return;
    chat.seen.add(m.iv);
    let text;
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(m.iv), additionalData: enc.encode(m.from + '>' + m.to) }, chat.key, unb64(m.ct));
      text = dec.decode(plain);
    } catch { text = '⚠️ رسالة ما انفكّت'; }
    const p = el('p', m.from === me.username ? 'mine' : 'theirs', text);
    $('dmMessages').append(p); $('dmMessages').scrollTop = 1e9;
  }));
}
socket.on('dm', m => {
  const other = m.from === me.username ? m.to : m.from;
  if (dmWith?.username === other && !$('dm').hidden) showDm(m);
  else if (m.from !== me.username) toast(`💬 رسالة خاصة جديدة من ${at(friends.find(f => f.username === m.from)?.handle || m.from)}`);
});
$('dmForm').onsubmit = async e => {
  e.preventDefault();
  const text = $('dmText').value.trim();
  if (!text || !dmWith) return;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(me.username + '>' + dmWith.username) }, dmWith.key, enc.encode(text));
  socket.emit('dm-send', { to: dmWith.username, iv: b64(iv), ct: b64(ct) }, r => { if (r.error) toast(r.error); });
  $('dmText').value = '';
};
$('dmClose').onclick = () => { $('dm').hidden = true; dmWith = null; };
$('privateBtn').onclick = () => { loadFriends(); $('sheet').hidden = false; };
$('sheetClose').onclick = () => { $('sheet').hidden = true; };

/* ---------- البروفايل والتبويبات ---------- */
function showTab(name) {
  for (const t of ['rooms', 'friends', 'me']) { $('tab-' + t).hidden = t !== name; document.querySelector(`[data-tab="${t}"]`).classList.toggle('active', t === name); }
  if (name === 'me') { reloadMe(); loadBlocked(); } else if (name === 'friends') loadFriends(); else loadRooms();
}
document.querySelectorAll('[data-tab]').forEach(b => { b.onclick = () => showTab(b.dataset.tab); });
$('saveName').onclick = async () => { try { setMe(await api('name', { name: $('pName').value })); toast('انحفظ ✅'); } catch (e) { toast(e.message); } };
$('logout').onclick = async () => {
  try { await keyStore('readwrite', s => s.delete(me.username)); await api('logout', {}); } catch {}
  location.href = '/';
};
$('shareApp').onclick = () => share(inviteLink());

(async () => {
  if (!window.crypto?.subtle) return void ($('error').textContent = 'لازم تفتح التطبيق برابط https');
  try {
    const data = await api('me');
    privateKey = await keyStore('readonly', s => s.get(data.username));
    if (privateKey) signedIn(data);
  } catch {}
})();
