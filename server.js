// ひみつきちチャット - 合言葉を知っている友だちだけのチャット（グループ＋1対1）
// 使い方: node server.js
//   環境変数 INVITE_CODE  … 登録に必要な合言葉（必ず設定してください）
//   環境変数 DATABASE_URL … PostgreSQL の接続URL（設定するとメッセージがずっと保存されます）
//                           未設定なら data.json に保存（Renderの無料プランでは再起動で消えます）
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const INVITE_CODE = process.env.INVITE_CODE || crypto.randomBytes(3).toString('hex');
const MAX_TEXT = 1000;
const HTML_PATH = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public', 'index.html')
  : path.join(__dirname, 'index.html');

// ================= 保存先 =================
function makeFileStore() {
  const file = path.join(__dirname, 'data.json');
  let d = { users: [], sessions: [], messages: [], reads: [], images: {}, groups: [], seq: 0 };
  try { d = Object.assign(d, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (e) {}
  let t = null;
  const save = () => { clearTimeout(t); t = setTimeout(() => fs.writeFile(file, JSON.stringify(d), () => {}), 200); };
  return {
    kind: 'file',
    async init() {},
    async getUserByName(name) { return d.users.find((u) => u.name_key === name.toLowerCase()) || null; },
    async getUser(id) { return d.users.find((u) => u.id === id) || null; },
    async listUsers() { return d.users.map(({ id, name, created, avatar }) => ({ id, name, created, avatar: avatar || '' })); },
    async addUser(u) { d.users.push(u); save(); },
    async setAvatar(id, avatar) { const u = d.users.find((x) => x.id === id); if (u) { u.avatar = avatar; save(); } },
    async addSession(token, userId) { d.sessions.push({ token, user_id: userId, created: Date.now() }); save(); },
    async getSession(token) { return d.sessions.find((s) => s.token === token) || null; },
    async delSession(token) { d.sessions = d.sessions.filter((s) => s.token !== token); save(); },
    async addMessage(m) { m.id = ++d.seq; d.messages.push(m); save(); return m; },
    async getMessage(id) { return d.messages.find((m) => m.id === id) || null; },
    async deleteMessage(id) { const m = d.messages.find((x) => x.id === id); if (m) { if (m.img) delete d.images[m.img]; m.text = ''; m.img = null; m.deleted = true; save(); } },
    async addImage(img) { d.images[img.id] = { conv: img.conv, mime: img.mime, data: img.data.toString('base64') }; save(); },
    async getImage(id) { const i = d.images[id]; return i ? { conv: i.conv, mime: i.mime, data: Buffer.from(i.data, 'base64') } : null; },
    async listMessages(conv, before, limit) {
      const arr = d.messages.filter((m) => m.conv === conv && (!before || m.id < before));
      return arr.slice(-limit);
    },
    async createGroup(g) { d.groups.push({ id: g.id, name: g.name, owner: g.owner, created: g.created, members: [...g.members] }); save(); },
    async getGroup(id) { const g = d.groups.find((x) => x.id === id); return g ? { ...g, members: [...g.members] } : null; },
    async groupsFor(userId) { return d.groups.filter((g) => g.members.includes(userId)).map((g) => ({ ...g, members: [...g.members] })); },
    async addMembers(id, ids) { const g = d.groups.find((x) => x.id === id); if (g) { for (const u of ids) if (!g.members.includes(u)) g.members.push(u); save(); } },
    async removeMember(id, uid) { const g = d.groups.find((x) => x.id === id); if (g) { g.members = g.members.filter((u) => u !== uid); save(); } },
    async convSummaries(userId) {
      const myGroups = new Set(d.groups.filter((g) => g.members.includes(userId)).map((g) => 'g:' + g.id));
      const out = new Map();
      for (const m of d.messages) {
        if (!(m.conv === 'group' || myGroups.has(m.conv) || dmHas(m.conv, userId))) continue;
        const s = out.get(m.conv) || { conv: m.conv, last: null, unread: 0 };
        s.last = m;
        out.set(m.conv, s);
      }
      for (const s of out.values()) {
        const r = d.reads.find((x) => x.user_id === userId && x.conv === s.conv);
        const lastRead = r ? r.last_id : 0;
        s.unread = d.messages.filter((m) => m.conv === s.conv && m.id > lastRead && m.from_id !== userId && !m.deleted).length;
      }
      return [...out.values()];
    },
    async getReads(conv) { return d.reads.filter((x) => x.conv === conv).map((x) => ({ user: x.user_id, lastId: x.last_id })); },
    async setRead(userId, conv, lastId) {
      const r = d.reads.find((x) => x.user_id === userId && x.conv === conv);
      if (r) r.last_id = Math.max(r.last_id, lastId); else d.reads.push({ user_id: userId, conv, last_id: lastId });
      save();
    },
  };
}

function makePgStore(url) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false }, max: 5 });
  const q = (sql, params) => pool.query(sql, params).then((r) => r.rows);
  const toMsg = (r) => r && ({ id: Number(r.id), conv: r.conv, from_id: r.from_id, text: r.text, ts: Number(r.ts), deleted: r.deleted, img: r.img || null, stamp: r.stamp || null });
  const toGroup = (rows) => { const m = new Map(); for (const r of rows) { if (!m.has(r.id)) m.set(r.id, { id: r.id, name: r.name, owner: r.owner, created: Number(r.created), members: [] }); if (r.user_id) m.get(r.id).members.push(r.user_id); } return [...m.values()]; };
  return {
    kind: 'postgres',
    async init() {
      await q(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, created BIGINT NOT NULL)`);
      await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar TEXT`);
      await q(`CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, created BIGINT NOT NULL)`);
      await q(`CREATE TABLE IF NOT EXISTS messages (id BIGSERIAL PRIMARY KEY, conv TEXT NOT NULL, from_id TEXT NOT NULL, text TEXT NOT NULL, ts BIGINT NOT NULL, deleted BOOLEAN NOT NULL DEFAULT FALSE)`);
      await q(`CREATE INDEX IF NOT EXISTS messages_conv_id ON messages (conv, id)`);
      await q(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS img TEXT`);
      await q(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS stamp TEXT`);
      await q(`CREATE TABLE IF NOT EXISTS chat_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, created BIGINT NOT NULL)`);
      await q(`CREATE TABLE IF NOT EXISTS group_members (group_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (group_id, user_id))`);
      await q(`CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, conv TEXT NOT NULL, mime TEXT NOT NULL, data BYTEA NOT NULL, created BIGINT NOT NULL)`);
      await q(`CREATE TABLE IF NOT EXISTS reads (user_id TEXT NOT NULL, conv TEXT NOT NULL, last_id BIGINT NOT NULL, PRIMARY KEY (user_id, conv))`);
    },
    async getUserByName(name) { return (await q('SELECT * FROM users WHERE name_key=$1', [name.toLowerCase()]))[0] || null; },
    async getUser(id) { return (await q('SELECT * FROM users WHERE id=$1', [id]))[0] || null; },
    async listUsers() { return (await q('SELECT id, name, created, avatar FROM users ORDER BY created')).map((u) => ({ id: u.id, name: u.name, created: Number(u.created), avatar: u.avatar || '' })); },
    async addUser(u) { await q('INSERT INTO users (id,name,name_key,pass,created,avatar) VALUES ($1,$2,$3,$4,$5,$6)', [u.id, u.name, u.name_key, u.pass, u.created, u.avatar || '']); },
    async setAvatar(id, avatar) { await q('UPDATE users SET avatar=$2 WHERE id=$1', [id, avatar]); },
    async addSession(token, userId) { await q('INSERT INTO sessions (token,user_id,created) VALUES ($1,$2,$3)', [token, userId, Date.now()]); },
    async getSession(token) { return (await q('SELECT * FROM sessions WHERE token=$1', [token]))[0] || null; },
    async delSession(token) { await q('DELETE FROM sessions WHERE token=$1', [token]); },
    async addMessage(m) {
      const r = (await q('INSERT INTO messages (conv,from_id,text,ts,img,stamp) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [m.conv, m.from_id, m.text, m.ts, m.img || null, m.stamp || null]))[0];
      return toMsg(r);
    },
    async getMessage(id) { return toMsg((await q('SELECT * FROM messages WHERE id=$1', [id]))[0]); },
    async deleteMessage(id) {
      const r = (await q('SELECT img FROM messages WHERE id=$1', [id]))[0];
      if (r && r.img) await q('DELETE FROM images WHERE id=$1', [r.img]);
      await q(`UPDATE messages SET text='', img=NULL, stamp=NULL, deleted=TRUE WHERE id=$1`, [id]);
    },
    async addImage(img) { await q('INSERT INTO images (id,conv,mime,data,created) VALUES ($1,$2,$3,$4,$5)', [img.id, img.conv, img.mime, img.data, Date.now()]); },
    async getImage(id) { const r = (await q('SELECT conv, mime, data FROM images WHERE id=$1', [id]))[0]; return r || null; },
    async listMessages(conv, before, limit) {
      const rows = before
        ? await q('SELECT * FROM messages WHERE conv=$1 AND id<$2 ORDER BY id DESC LIMIT $3', [conv, before, limit])
        : await q('SELECT * FROM messages WHERE conv=$1 ORDER BY id DESC LIMIT $2', [conv, limit]);
      return rows.reverse().map(toMsg);
    },
    async createGroup(g) {
      await q('INSERT INTO chat_groups (id,name,owner,created) VALUES ($1,$2,$3,$4)', [g.id, g.name, g.owner, g.created]);
      for (const u of g.members) await q('INSERT INTO group_members (group_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [g.id, u]);
    },
    async getGroup(id) { return toGroup(await q('SELECT g.*, gm.user_id FROM chat_groups g LEFT JOIN group_members gm ON gm.group_id=g.id WHERE g.id=$1', [id]))[0] || null; },
    async groupsFor(userId) {
      return toGroup(await q('SELECT g.*, gm.user_id FROM chat_groups g JOIN group_members gm ON gm.group_id=g.id WHERE g.id IN (SELECT group_id FROM group_members WHERE user_id=$1) ORDER BY g.created', [userId]));
    },
    async addMembers(id, ids) { for (const u of ids) await q('INSERT INTO group_members (group_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, u]); },
    async removeMember(id, uid) { await q('DELETE FROM group_members WHERE group_id=$1 AND user_id=$2', [id, uid]); },
    async convSummaries(userId) {
      const gconvs = (await q('SELECT group_id FROM group_members WHERE user_id=$1', [userId])).map((r) => 'g:' + r.group_id);
      const rows = await q(
        `SELECT DISTINCT ON (m.conv) m.*,
           (SELECT COUNT(*) FROM messages u WHERE u.conv=m.conv AND u.from_id<>$1 AND NOT u.deleted
              AND u.id > COALESCE((SELECT last_id FROM reads r WHERE r.user_id=$1 AND r.conv=m.conv),0)) AS unread
         FROM messages m
         WHERE m.conv='group' OR m.conv LIKE $2 OR m.conv LIKE $3 OR m.conv = ANY($4::text[])
         ORDER BY m.conv, m.id DESC`,
        [userId, `dm:${userId}:%`, `dm:%:${userId}`, gconvs]
      );
      return rows.map((r) => ({ conv: r.conv, last: toMsg(r), unread: Number(r.unread) }));
    },
    async getReads(conv) { return (await q('SELECT user_id, last_id FROM reads WHERE conv=$1', [conv])).map((r) => ({ user: r.user_id, lastId: Number(r.last_id) })); },
    async setRead(userId, conv, lastId) {
      await q(`INSERT INTO reads (user_id,conv,last_id) VALUES ($1,$2,$3)
               ON CONFLICT (user_id,conv) DO UPDATE SET last_id=GREATEST(reads.last_id, EXCLUDED.last_id)`, [userId, conv, lastId]);
    },
  };
}

const store = process.env.DATABASE_URL ? makePgStore(process.env.DATABASE_URL) : makeFileStore();

// ================= ユーティリティ =================
function hashPass(pass, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + crypto.scryptSync(pass, salt, 32).toString('hex');
}
function checkPass(pass, stored) {
  const [salt, h] = stored.split(':');
  const a = Buffer.from(h, 'hex');
  const b = crypto.scryptSync(pass, salt, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function dmConv(a, b) { return 'dm:' + [a, b].sort().join(':'); }
function dmHas(conv, userId) {
  const p = String(conv).split(':');
  return p.length === 3 && p[0] === 'dm' && (p[1] === userId || p[2] === userId);
}
async function canSee(conv, userId) {
  if (conv === 'group') return true;
  if (dmHas(conv, userId)) return true;
  if (/^g:[0-9a-f]+$/.test(conv)) { const g = await store.getGroup(conv.slice(2)); return !!g && g.members.includes(userId); }
  return false;
}
async function members(conv) {
  if (conv === 'group') return null;
  if (conv.startsWith('g:')) { const g = await store.getGroup(conv.slice(2)); return g ? g.members : []; }
  return conv.split(':').slice(1);
}
const STAMPS = ['👍', '😂', '😭', '🥺', '😡', '🙏', '🎉', '❤️', '👀', '🤔', '😴', '🔥', '💯', '🙆', '🙅', '👋'];
const pubGroup = (g) => ({ id: g.id, conv: 'g:' + g.id, name: g.name, owner: g.owner, members: g.members });

// 連投・総当たり対策（簡易）
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  return arr.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 600000)) hits.delete(k); }, 60000);

// ================= リアルタイム（SSE） =================
const clients = new Map(); // userId -> Set(res)
function push(userIds, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const targets = userIds || [...clients.keys()];
  for (const id of targets) for (const res of clients.get(id) || []) { try { res.write(payload); } catch (e) {} }
}
function online() { return [...clients.keys()]; }
// 画面を開いている合図（ハートビート）が途切れた人はオフラインにする
const lastSeen = new Map(); // userId -> ts
setInterval(() => {
  const now = Date.now(); let changed = false;
  for (const [id, set] of clients) {
    if (now - (lastSeen.get(id) || 0) > 45000) {
      for (const res of set) { try { res.end(); } catch (e) {} }
      clients.delete(id); lastSeen.delete(id); changed = true;
    }
  }
  if (changed) push(null, 'presence', { online: online() });
}, 10000);
setInterval(() => { for (const set of clients.values()) for (const res of set) { try { res.write(': ping\n\n'); } catch (e) {} } }, 20000);

// ================= HTTP =================
function readBody(req, limit = 20000) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
async function auth(req, url) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token');
  if (!token) return null;
  const s = await store.getSession(token);
  if (!s) return null;
  const u = await store.getUser(s.user_id);
  return u ? { user: u, token } : null;
}
const pub = (m) => ({ id: m.id, conv: m.conv, from: m.from_id, text: m.deleted ? '' : m.text, ts: m.ts, deleted: !!m.deleted, img: m.deleted ? null : (m.img || null), stamp: m.deleted ? null : (m.stamp || null) });
const MAX_IMG = 3 * 1024 * 1024;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
      res.end(fs.readFileSync(HTML_PATH));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      const a = await auth(req, url);
      if (!a) { res.writeHead(401); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 3000\n\n');
      const id = a.user.id;
      lastSeen.set(id, Date.now());
      const wasOnline = clients.has(id);
      if (!clients.has(id)) clients.set(id, new Set());
      clients.get(id).add(res);
      if (!wasOnline) push(null, 'presence', { online: online() });
      else res.write(`event: presence\ndata: ${JSON.stringify({ online: online() })}\n\n`);
      req.on('close', () => {
        const set = clients.get(id);
        if (set) { set.delete(res); if (!set.size) { clients.delete(id); push(null, 'presence', { online: online() }); } }
      });
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/img/')) {
      const a = await auth(req, url);
      if (!a) { res.writeHead(401); res.end(); return; }
      const img = await store.getImage(url.pathname.slice(5));
      if (!img || !(await canSee(img.conv, a.user.id))) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': img.mime, 'Cache-Control': 'private, max-age=31536000, immutable' });
      res.end(img.data);
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      const action = url.pathname.slice(5);
      const body = req.method === 'POST' ? await readBody(req, action === 'send' ? MAX_IMG * 1.4 + 10000 : action === 'hook' ? 16 * 1024 * 1024 : 20000) : {};

      if (action === 'signup' && req.method === 'POST') {
        if (limited('signup:' + ip, 10, 600000)) return json(res, 429, { error: '少し時間をおいてから試してね。' });
        if (String(body.invite || '').trim() !== INVITE_CODE) return json(res, 400, { error: '合言葉がちがいます。' });
        const name = String(body.name || '').trim();
        const pass = String(body.pass || '');
        if (!/^[^\s<>]{1,16}$/.test(name)) return json(res, 400, { error: '名前は16文字まで（空白なし）にしてね。' });
        if (pass.length < 6) return json(res, 400, { error: 'パスワードは6文字以上にしてね。' });
        if (await store.getUserByName(name)) return json(res, 400, { error: 'その名前はもう使われています。' });
        const u = { id: crypto.randomBytes(8).toString('hex'), name, name_key: name.toLowerCase(), pass: hashPass(pass), created: Date.now(), avatar: '' };
        await store.addUser(u);
        const token = crypto.randomBytes(24).toString('hex');
        await store.addSession(token, u.id);
        push(null, 'users', { users: await store.listUsers() });
        return json(res, 200, { token, me: { id: u.id, name: u.name } });
      }

      if (action === 'login' && req.method === 'POST') {
        if (limited('login:' + ip, 15, 600000)) return json(res, 429, { error: '少し時間をおいてから試してね。' });
        const u = await store.getUserByName(String(body.name || '').trim());
        if (!u || !checkPass(String(body.pass || ''), u.pass)) return json(res, 400, { error: '名前かパスワードがちがいます。' });
        const token = crypto.randomBytes(24).toString('hex');
        await store.addSession(token, u.id);
        return json(res, 200, { token, me: { id: u.id, name: u.name } });
      }

      // 外部サイト（らくがきリレー）からの自動投稿。合言葉HOOK_SECRETで認証。
      if (action === 'hook' && req.method === 'POST') {
        const SECRET = process.env.HOOK_SECRET;
        if (!SECRET) return json(res, 404, { error: 'hook disabled' });
        if (String(body.secret || '') !== SECRET) return json(res, 403, { error: 'secret' });
        if (limited('hook', 20, 600000)) return json(res, 429, { error: 'busy' });
        const conv = 'group';
        const albums = Array.isArray(body.albums) ? body.albums.slice(0, 12) : [];
        const posted = [];
        const postMsg = async (fields) => {
          const m = await store.addMessage(Object.assign({ conv, from_id: 'rakugaki', text: '', ts: Date.now(), deleted: false, img: null, stamp: null }, fields));
          posted.push(m);
        };
        const postImg = async (dataUrl) => {
          const mt = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
          if (!mt) return;
          const data = Buffer.from(mt[2], 'base64');
          if (data.length > MAX_IMG) return;
          const imgId = crypto.randomBytes(12).toString('hex');
          await store.addImage({ id: imgId, conv, mime: mt[1], data });
          await postMsg({ img: imgId });
        };
        await postMsg({ text: '🎨 らくがきリレーが終わったよ！けっかを見てね〜' });
        for (let ai = 0; ai < albums.length; ai++) {
          const chain = Array.isArray(albums[ai]) ? albums[ai].slice(0, 30) : [];
          await postMsg({ text: '―― アルバム ' + (ai + 1) + ' / ' + albums.length + ' ――' });
          for (const e of chain) {
            const by = String((e && e.by) || '？').slice(0, 20);
            if (e && e.type === 'draw') await postImg(e.content);
            else await postMsg({ text: by + '：' + String((e && e.content) || '').slice(0, 200) });
          }
        }
        for (const m of posted) push(null, 'message', pub(m));
        return json(res, 200, { ok: true, count: posted.length });
      }

      const a = await auth(req, url);
      if (!a) return json(res, 401, { error: 'ログインしてね。' });
      const me = a.user;

      if (action === 'ping') { if (clients.has(me.id)) lastSeen.set(me.id, Date.now()); return json(res, 200, { ok: true, online: clients.has(me.id) }); }

      if (action === 'logout') { await store.delSession(a.token); return json(res, 200, { ok: true }); }

      if (action === 'bootstrap') {
        return json(res, 200, {
          me: { id: me.id, name: me.name },
          users: await store.listUsers(),
          convs: (await store.convSummaries(me.id)).map((s) => ({ conv: s.conv, unread: s.unread, last: pub(s.last) })),
          online: online(),
          groups: (await store.groupsFor(me.id)).map(pubGroup),
          stamps: STAMPS,
        });
      }

      if (action === 'group-create' && req.method === 'POST') {
        const name = String(body.name || '').replace(/\s+/g, ' ').trim().slice(0, 20);
        if (!name) return json(res, 400, { error: 'グループ名を入れてね。' });
        const ids = [...new Set((Array.isArray(body.members) ? body.members : []).map(String))].slice(0, 50);
        const valid = [];
        for (const id of ids) if (id !== me.id && (await store.getUser(id))) valid.push(id);
        if (!valid.length) return json(res, 400, { error: 'メンバーを1人以上選んでね。' });
        const g = { id: crypto.randomBytes(8).toString('hex'), name, owner: me.id, created: Date.now(), members: [me.id, ...valid] };
        await store.createGroup(g);
        push(g.members, 'groups', { changed: true });
        const m = await store.addMessage({ conv: 'g:' + g.id, from_id: 'system', text: me.name + ' さんがグループ「' + name + '」を作りました。', ts: Date.now(), deleted: false });
        push(g.members, 'message', pub(m));
        return json(res, 200, { group: pubGroup(g) });
      }

      if (action === 'group-add' && req.method === 'POST') {
        const g = await store.getGroup(String(body.id || ''));
        if (!g || !g.members.includes(me.id)) return json(res, 403, { error: 'このグループには入っていません。' });
        const add = [];
        for (const id of (Array.isArray(body.members) ? body.members : []).map(String)) if (!g.members.includes(id) && (await store.getUser(id))) add.push(id);
        if (!add.length) return json(res, 400, { error: '追加する人を選んでね。' });
        await store.addMembers(g.id, add);
        const names = []; for (const id of add) names.push((await store.getUser(id)).name);
        push([...g.members, ...add], 'groups', { changed: true });
        const m = await store.addMessage({ conv: 'g:' + g.id, from_id: 'system', text: me.name + ' さんが ' + names.join('、') + ' さんを追加しました。', ts: Date.now(), deleted: false });
        push([...g.members, ...add], 'message', pub(m));
        return json(res, 200, { ok: true });
      }

      if (action === 'group-leave' && req.method === 'POST') {
        const g = await store.getGroup(String(body.id || ''));
        if (!g || !g.members.includes(me.id)) return json(res, 400, { error: 'このグループには入っていません。' });
        await store.removeMember(g.id, me.id);
        const rest = g.members.filter((u) => u !== me.id);
        push(g.members, 'groups', { changed: true });
        if (rest.length) {
          const m = await store.addMessage({ conv: 'g:' + g.id, from_id: 'system', text: me.name + ' さんが退出しました。', ts: Date.now(), deleted: false });
          push(rest, 'message', pub(m));
        }
        return json(res, 200, { ok: true });
      }

      if (action === 'group-remove' && req.method === 'POST') {
        const g = await store.getGroup(String(body.id || ''));
        if (!g || !g.members.includes(me.id)) return json(res, 403, { error: 'このグループには入っていません。' });
        if (g.owner !== me.id) return json(res, 403, { error: 'メンバーを外せるのはグループを作った人だけです。' });
        const target = String(body.user || '');
        if (!target || target === me.id || !g.members.includes(target)) return json(res, 400, { error: '外す人を選んでね。' });
        const tu = await store.getUser(target);
        await store.removeMember(g.id, target);
        push(g.members, 'groups', { changed: true });
        const rest = g.members.filter((u) => u !== target);
        if (rest.length) {
          const m = await store.addMessage({ conv: 'g:' + g.id, from_id: 'system', text: me.name + ' さんが ' + (tu ? tu.name : '') + ' さんを外しました。', ts: Date.now(), deleted: false });
          push(rest, 'message', pub(m));
        }
        return json(res, 200, { ok: true });
      }

      if (action === 'set-avatar' && req.method === 'POST') {
        let a = String(body.avatar || '').trim();
        // 絵文字など短い文字列のみ（最大8コードポイント）。空なら頭文字に戻す。
        if ([...a].length > 8) a = [...a].slice(0, 8).join('');
        await store.setAvatar(me.id, a);
        push(null, 'users', { users: await store.listUsers() });
        return json(res, 200, { ok: true, avatar: a });
      }

      if (action === 'messages') {
        const conv = url.searchParams.get('conv') || '';
        if (!(await canSee(conv, me.id))) return json(res, 403, { error: '見られません。' });
        const before = Number(url.searchParams.get('before')) || 0;
        const list = await store.listMessages(conv, before, 50);
        return json(res, 200, { messages: list.map(pub), more: list.length === 50, reads: await store.getReads(conv) });
      }

      if (action === 'send' && req.method === 'POST') {
        if (limited('send:' + me.id, 20, 10000)) return json(res, 429, { error: '送るのが速すぎます。少し待ってね。' });
        let conv = String(body.conv || '');
        if (conv.startsWith('g:')) {
          if (!(await canSee(conv, me.id))) return json(res, 403, { error: 'このグループには入っていません。' });
        } else if (conv !== 'group') {
          const other = String(body.to || '');
          if (!other || other === me.id || !(await store.getUser(other))) return json(res, 400, { error: '相手が見つかりません。' });
          conv = dmConv(me.id, other);
        }
        const text = String(body.text || '').replace(/\r/g, '').trim().slice(0, MAX_TEXT);
        let imgId = null;
        if (body.image) {
          const mt = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(body.image));
          if (!mt) return json(res, 400, { error: '写真を送れませんでした。' });
          const data = Buffer.from(mt[2], 'base64');
          if (data.length > MAX_IMG) return json(res, 400, { error: '写真が大きすぎます。' });
          imgId = crypto.randomBytes(12).toString('hex');
          await store.addImage({ id: imgId, conv, mime: mt[1], data });
        }
        const stamp = body.stamp && STAMPS.includes(String(body.stamp)) ? String(body.stamp) : null;
        if (body.stamp && !stamp) return json(res, 400, { error: 'そのスタンプは使えません。' });
        if (!text && !imgId && !stamp) return json(res, 400, { error: '空のメッセージは送れません。' });
        const m = await store.addMessage({ conv, from_id: me.id, text: stamp ? '' : text, ts: Date.now(), deleted: false, img: stamp ? null : imgId, stamp });
        await store.setRead(me.id, conv, m.id);
        const mem = await members(conv);
        push(mem, 'message', pub(m));
        push(mem, 'read', { conv, user: me.id, lastId: m.id });
        return json(res, 200, { message: pub(m) });
      }

      if (action === 'delete' && req.method === 'POST') {
        const m = await store.getMessage(Number(body.id));
        if (!m || m.from_id !== me.id) return json(res, 403, { error: '自分のメッセージだけ消せます。' });
        await store.deleteMessage(m.id);
        push(await members(m.conv), 'deleted', { id: m.id, conv: m.conv });
        return json(res, 200, { ok: true });
      }

      if (action === 'read' && req.method === 'POST') {
        const conv = String(body.conv || '');
        if (!(await canSee(conv, me.id))) return json(res, 403, { error: '見られません。' });
        const lastId = Number(body.lastId) || 0;
        await store.setRead(me.id, conv, lastId);
        push(await members(conv), 'read', { conv, user: me.id, lastId });
        return json(res, 200, { ok: true });
      }

      return json(res, 404, { error: 'not found' });
    }

    res.writeHead(404); res.end('not found');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'エラーが起きました。' });
  }
});

store.init().then(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('');
    console.log('  ひみつきちチャット 起動しました！ (port ' + PORT + ')');
    console.log('  保存先: ' + (store.kind === 'postgres' ? 'PostgreSQL（ずっと保存）' : 'data.json'));
    if (!process.env.INVITE_CODE) console.log('  ※ INVITE_CODE が未設定なので、今回の合言葉は「' + INVITE_CODE + '」です');
    console.log('');
  });
}).catch((e) => { console.error('起動に失敗しました:', e.message); process.exit(1); });
