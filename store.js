// التخزين: Postgres إذا وُجد DATABASE_URL، وإلا ذاكرة مؤقتة للتجربة
// المستخدمون يبقون في الذاكرة (نسخة سيرفر واحدة) حتى لا تتضارب التعديلات
async function openStore() {
  const users = new Map();
  const names = new Map(); // اسم @ -> معرّف الحساب (للتجربة بلا قاعدة بيانات)
  const url = process.env.DATABASE_URL;
  if (!url) {
    const msgs = [];
    return {
      persistent: false,
      getUser: async n => users.get(n) || null,
      createUser: async u => (users.has(u.username) ? false : !!users.set(u.username, u)),
      saveUser: async () => {},
      owner: async n => names.get(n) || (users.has(n) ? n : null),
      claim: async (n, id) => { const o = names.get(n) || (users.has(n) ? n : null); if (o && o !== id) return false; names.set(n, id); return true; },
      release: async (n, id) => { if (names.get(n) === id) names.delete(n); },
      countNames: async id => [...names.values()].filter(v => v === id).length,
      addMessage: async m => { msgs.push(m); if (msgs.length > 20000) msgs.shift(); },
      history: async (a, b) => msgs.filter(m => (m.from === a && m.to === b) || (m.from === b && m.to === a)).slice(-100),
    };
  }
  const { Pool } = require('pg');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
  const clean = url.replace(/([?&])(sslmode|channel_binding)=[^&]*&?/g, '$1').replace(/[?&]$/, '');
  const db = new Pool({ connectionString: clean, ssl: local ? false : { rejectUnauthorized: true }, max: 5 });
  db.on('error', e => console.error('db', e.message));
  await db.query('CREATE TABLE IF NOT EXISTS users (username text PRIMARY KEY, data jsonb NOT NULL)');
  await db.query('CREATE TABLE IF NOT EXISTS messages (id bigserial PRIMARY KEY, pair text NOT NULL, data jsonb NOT NULL)');
  await db.query('CREATE INDEX IF NOT EXISTS messages_pair ON messages (pair, id DESC)');
  // إضافة فقط: جدول جديد لحجز أسماء @ ، ولا تعديل على الجداول القديمة
  await db.query('CREATE TABLE IF NOT EXISTS names (name text PRIMARY KEY, uid text NOT NULL)');
  await db.query('INSERT INTO names (name, uid) SELECT username, username FROM users ON CONFLICT DO NOTHING');
  const owner = async n => (await db.query('SELECT uid FROM names WHERE name=$1 UNION ALL SELECT username FROM users WHERE username=$1 LIMIT 1', [n])).rows[0]?.uid || null;
  const pair = (a, b) => [a, b].sort().join(':');
  const loading = new Map();
  const getUser = async n => {
    if (users.has(n)) return users.get(n);
    if (!loading.has(n)) loading.set(n, db.query('SELECT data FROM users WHERE username=$1', [n]).then(r => {
      if (r.rows[0] && !users.has(n)) users.set(n, r.rows[0].data);
      return users.get(n) || null;
    }).finally(() => loading.delete(n)));
    return loading.get(n);
  };
  return {
    persistent: true,
    getUser,
    owner,
    claim: async (n, id) => {
      const o = await owner(n);
      if (o && o !== id) return false;
      const r = await db.query('INSERT INTO names VALUES ($1,$2) ON CONFLICT DO NOTHING', [n, id]);
      return !!r.rowCount || (await owner(n)) === id;   // القيد الفريد يحسم التسجيل المتزامن
    },
    release: async (n, id) => { await db.query('DELETE FROM names WHERE name=$1 AND uid=$2', [n, id]); },
    countNames: async id => +(await db.query('SELECT count(*) FROM names WHERE uid=$1', [id])).rows[0].count,
    createUser: async u => {
      const r = await db.query('INSERT INTO users VALUES ($1,$2) ON CONFLICT DO NOTHING', [u.username, JSON.stringify(u)]);
      if (r.rowCount) users.set(u.username, u);
      return !!r.rowCount;
    },
    saveUser: async u => { await db.query('UPDATE users SET data=$2 WHERE username=$1', [u.username, JSON.stringify(u)]); },
    addMessage: async m => { await db.query('INSERT INTO messages (pair, data) VALUES ($1,$2)', [pair(m.from, m.to), JSON.stringify(m)]); },
    history: async (a, b) => (await db.query('SELECT data FROM messages WHERE pair=$1 ORDER BY id DESC LIMIT 100', [pair(a, b)])).rows.map(r => r.data).reverse(),
  };
}
module.exports = { openStore };
