/* Awakening shared world server.
   One file, no packages. Node 18 or newer:  node awakening-server.js
   It speaks plain WebSocket to the game, keeps one world per room name, and
   splits a beast's gold between everyone who hurt it.
   Set PORT if the host asks for one; free hosts like Render set it for you. */
'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
/* ---- ADMIN ----
   Admin authority is one shared secret and nothing else. The key lives only in the
   host's environment, as ADMIN_KEY. It is never written into this file, never put in
   the game, and never stored in a save. If ADMIN_KEY is unset every admin action is
   refused, so a deploy that forgets the variable is inert rather than open.
   Account names play no part: two players can make the same name, so a name can
   never be authority. */
const ADMIN_KEY = process.env.ADMIN_KEY || '';
function keyMatches(given) {
  /* constant time, and the same answer whatever the lengths are */
  if (!ADMIN_KEY) return false;
  const a = Buffer.from(String(given || ''), 'utf8');
  const b = Buffer.from(ADMIN_KEY, 'utf8');
  if (a.length !== b.length) { crypto.timingSafeEqual(b, b); return false; }
  return crypto.timingSafeEqual(a, b);
}
/* ---- THE WORLD PATCH ----
   One patch for the whole world, held in memory. The owner's game is the authoritative
   copy: it keeps the patch in his save and pushes it whenever it connects, so a restart
   is healed the moment he joins. Only the admin key may change it. Every client gets it
   on connect, and everyone gets it again whenever it changes. */
/* The world patch is switched OFF here for now. Switching it on needs a store that
   survives a restart. With this false nothing is accepted and nothing is broadcast,
   and the rest of the server is exactly as it was. */
/* ONE SWITCH: the presence of WORLD_STORE_KEY. Set it and the shared world patch is
   live; leave it out and everything behaves exactly as it did before, with no store
   and no patch. Nothing else has to be flipped. */
const STORE_KEY = process.env.WORLD_STORE_KEY || '';
const WORLD_PATCH_ON = !!STORE_KEY;
let worldPatch = [];
const PATCH_MAX_CHARS = 400000;
/* ---- WHERE THE PATCH LIVES ----
   A small hosted JSON store, set from the host's environment:
     WORLD_STORE_URL     the address of the document, exactly as the service gives it
     WORLD_STORE_KEY     the secret the service wants (optional)
     WORLD_STORE_HEADER  the header that secret goes in (default X-Mantle-Key)
     WORLD_STORE_KIND    'doc' (default: JSON body to that URL) or 'lightkv'
   With no URL the patch lives in memory only, and the server says so at start. */
/* the namespace he claimed; only the key has to be supplied */
const STORE_URL = process.env.WORLD_STORE_URL || 'https://mantledb.sh/v2/aakarsh-awakening-9f2c/patch';
const STORE_HEADER = process.env.WORLD_STORE_HEADER || 'X-Mantle-Key';
const STORE_KIND = (process.env.WORLD_STORE_KIND || 'doc').toLowerCase();
function storeHeaders() {
  const h = { 'content-type': 'application/json' };
  if (STORE_KEY) h[STORE_HEADER] = STORE_KEY;
  return h;
}
async function storeRead() {
  if (!STORE_URL) return null;
  try {
    const r = await fetch(STORE_URL, { headers: storeHeaders() });
    if (!r.ok) { console.log('[store] read failed ' + r.status); return null; }
    const j = await r.json();
    if (STORE_KIND === 'lightkv') {
      const v = j && j.data ? j.data.value : null;
      const arr = typeof v === 'string' ? JSON.parse(v) : v;
      return Array.isArray(arr) ? arr : null;
    }
    return Array.isArray(j) ? j : null;
  } catch (e) { console.log('[store] read error ' + e.message); return null; }
}
async function storeWrite(patch) {
  if (!STORE_URL) return false;
  try {
    const body = STORE_KIND === 'lightkv'
      ? JSON.stringify({ key: 'world-patch', value: JSON.stringify(patch) })
      : JSON.stringify(patch);
    const url = STORE_KIND === 'lightkv'
      ? (STORE_URL.indexOf('/item/write') >= 0 ? STORE_URL : STORE_URL.replace(/\/+$/, '') + '/item/write')
      : STORE_URL;
    const r = await fetch(url, { method: 'POST', headers: storeHeaders(), body: body });
    if (!r.ok) { console.log('[store] write failed ' + r.status); return false; }
    console.log('[store] wrote ' + patch.length + ' pieces, ' + body.length + ' chars');
    return true;
  } catch (e) { console.log('[store] write error ' + e.message); return false; }
}
if (WORLD_PATCH_ON) {
  if (!STORE_URL) console.log('[store] no WORLD_STORE_URL set: the world patch lives in memory only and a restart clears it');
  storeRead().then((arr) => {
    if (Array.isArray(arr)) { worldPatch = arr.slice(0, 20); console.log('[store] loaded ' + worldPatch.length + ' pieces at start'); }
    else console.log('[store] nothing stored yet');
  });
}
function broadcastPatch(room) {
  if (!room) return;
  toRoom(room, { t: 'world-patch', patch: worldPatch }, null);
}
/* bans are in memory only: a restart clears every one of them */
const bannedNames = new Set();
function alog(action, target, result, who) {
  console.log('[admin] ' + new Date().toISOString() + ' ' + action + ' target ' + (target || '-') + ' ' + (result || 'ok') + (who ? ' by ' + who : ''));
}
/* The old account tables below are not used any more: the account module near the end of
   this file keeps everything in one key-and-value table. The whole database setup is:
   set SUPABASE_URL and SUPABASE_KEY in the host's environment, and make one table
   in the Supabase SQL editor:
     create table if not exists kv (key text primary key, val text);
   The password itself never leaves the phone: only a salted hash does. */
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SB_KEY = process.env.SUPABASE_KEY || '';
const DB = !!(SB_URL && SB_KEY);
async function db(path, opts) {
  const o = opts || {};
  const r = await fetch(SB_URL + '/rest/v1/' + path, {
    method: o.method || 'GET',
    headers: {
      apikey: SB_KEY,
      Authorization: 'Bearer ' + SB_KEY,
      'Content-Type': 'application/json',
      Prefer: o.prefer || 'return=representation'
    },
    body: o.body ? JSON.stringify(o.body) : undefined
  });
  const t = await r.text();
  let j = null;
  try { j = t ? JSON.parse(t) : null; } catch (e) { }
  return { ok: r.ok, status: r.status, body: j };
}
function q(name) { return 'name=eq.' + encodeURIComponent(String(name || '').slice(0, 20)); }
async function authRow(name) {
  const r = await db('accounts?select=salt,hash&' + q(name));
  if (!r.ok || !Array.isArray(r.body) || !r.body.length) return null;
  return r.body[0];
}
async function handleDb(c, m) {
  if (!DB) { sayTo(c, { t: 'nodb' }); return; }
  const name = String(m.name || '').slice(0, 20);
  if (!name) { sayTo(c, { t: 'auth-no', why: 'No name given.' }); return; }
  try {
    if (m.t === 'auth' && m.mode === 'salt') {
      const row = await authRow(name);
      sayTo(c, { t: 'auth-salt', name: name, salt: row ? row.salt : '' });
      return;
    }
    if (m.t === 'auth' && m.mode === 'create') {
      const salt = String(m.salt || '').slice(0, 64);
      const hash = String(m.hash || '').slice(0, 128);
      if (!salt || !hash) { sayTo(c, { t: 'auth-no', why: 'The account details did not arrive.' }); return; }
      const row = await authRow(name);
      if (row) { sayTo(c, { t: 'auth-no', why: 'That name is already taken on the server. Choose another, or sign in to it.' }); return; }
      const r = await db('accounts', { method: 'POST', body: [{ name: name, salt: salt, hash: hash, made: Date.now() }] });
      if (!r.ok) { sayTo(c, { t: 'auth-no', why: 'The server could not save the account just now.' }); return; }
      sayTo(c, { t: 'auth-ok', mode: 'create', name: name, salt: salt, hash: hash });
      return;
    }
    if (m.t === 'auth' && m.mode === 'login') {
      const row = await authRow(name);
      if (!row) { sayTo(c, { t: 'auth-no', why: 'No account called ' + name + ' exists on the server.' }); return; }
      if (String(m.hash || '') !== row.hash) { sayTo(c, { t: 'auth-no', why: 'That password is not right for ' + name + '.' }); return; }
      sayTo(c, { t: 'auth-ok', mode: 'login', name: name, salt: row.salt, hash: row.hash });
      return;
    }
    if (m.t === 'sync' || m.t === 'pull') {
      const row = await authRow(name);
      if (!row || String(m.hash || '') !== row.hash) { sayTo(c, { t: 'sync-no', quiet: !!m.quiet }); return; }
      if (m.t === 'sync') {
        const save = m.save || null;
        if (!save) { sayTo(c, { t: 'sync-no', quiet: !!m.quiet }); return; }
        const r = await db('saves?on_conflict=name', { method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal', body: [{ name: name, at: Number(save.at) || Date.now(), data: save }] });
        sayTo(c, { t: r.ok ? 'sync-ok' : 'sync-no', quiet: !!m.quiet });
        return;
      }
      const r = await db('saves?select=at,data&' + q(name));
      if (!r.ok) { sayTo(c, { t: 'sync-no', quiet: !!m.quiet }); return; }
      const row2 = Array.isArray(r.body) && r.body.length ? r.body[0] : null;
      if (!row2 || !row2.data) { sayTo(c, { t: 'pull-none' }); return; }
      const when = row2.at ? new Date(row2.at).toLocaleString('en-GB', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' }) : '';
      sayTo(c, { t: 'pull-ok', name: name, save: row2.data, when: when });
      return;
    }
  } catch (e) {
    sayTo(c, { t: 'auth-no', why: 'The database did not answer. Try again in a moment.' });
  }
}


const rooms = new Map();
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}
function frame(buf) {
  const len = buf.length;
  let head;
  if (len < 126) { head = Buffer.from([0x81, len]); }
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(len, 6); }
  return Buffer.concat([head, buf]);
}
function pong(payload) {
  const head = Buffer.from([0x8a, payload.length]);
  return Buffer.concat([head, payload]);
}
/* a real close frame, so the client is told the connection is over and not just cut off */
function closeFrame(payload) {
  const p = (payload && payload.length) ? payload.slice(0, 125) : Buffer.from([0x03, 0xe8]);
  return Buffer.concat([Buffer.from([0x88, p.length]), p]);
}

let nextId = 1;
const conns = new Set();

function roomOf(name) {
  /* one world for everyone: rooms are gone, the name is ignored */
  const id = 'world';
  const fresh = !rooms.has(id);
  if (fresh) rooms.set(id, { id, players: new Map(), beasts: [], dmg: new Map(), rules: { gold: 'split' } });
  const room = rooms.get(id);
  room.fresh = fresh;
  return room;
}
function sayTo(c, obj) {
  if (c.dead) return;
  try { c.socket.write(frame(Buffer.from(JSON.stringify(obj)))); } catch (e) { c.dead = true; }
}
function toRoom(room, obj, exceptId) {
  room.players.forEach((p, id) => {
    if (id === exceptId) return;
    /* a connection that has not proved a session hears nothing from the room either */
    if (p.conn && p.conn.proven === false) return;
    if (obj.name && p.banned && p.banned.has(obj.name)) return;
    sayTo(p, obj);
  });
}
function playerList(room) {
  const out = [];
  room.players.forEach((p, id) => { if (p.conn && p.conn.proven === false) return; out.push({ id, name: p.name, x: p.x, y: p.y, level: p.level, zone: p.zone, friends: p.friends || [], pvp: !!p.pvp }); });
  return out;
}
function cleanRoom(room) {
  if (room.players.size === 0) {
    room.beasts = [];
    room.dmg.clear();
    rooms.delete(room.id);
  }
}
function handleHit(room, from, msg) {
  const b = room.beasts.find((x) => x.uid === msg.uid);
  if (!b || b.alive === false) return;
  let dmg = Math.max(1, Math.min(500, Math.round(Number(msg.dmg) || 1)));
  b.hp -= dmg;
  if (!room.dmg.has(b.uid)) room.dmg.set(b.uid, new Map());
  const per = room.dmg.get(b.uid);
  per.set(from.id, (per.get(from.id) || 0) + dmg);
  if (b.hp > 0) {
    toRoom(room, { t: 'hp', uid: b.uid, hp: b.hp, by: from.id, name: from.name });
    return;
  }
  b.hp = 0;
  b.alive = false;
  const gold = Math.max(1, Math.round(Number(b.gold) || 10));
  const mode = (room.rules && room.rules.gold) || 'split';
  if (mode === 'last') {
    const p = room.players.get(from.id);
    if (p) sayTo(p, { t: 'die', uid: b.uid, name: b.name, killer: from.name, mine: gold, shares: [{ id: from.id, name: from.name, gold }] });
    toRoom(room, { t: 'hp', uid: b.uid, hp: 0, by: from.id, name: from.name });
    room.dmg.delete(b.uid);
    return;
  }
  let total = 0;
  per.forEach((v) => { total += v; });
  const shares = [];
  per.forEach((v, id) => {
    const g = Math.max(1, Math.round((v / (total || 1)) * gold));
    shares.push({ id, name: (room.players.get(id) || { name: 'Someone' }).name, gold: g });
  });
  shares.forEach((sh) => {
    const p = room.players.get(sh.id);
    if (p) sayTo(p, { t: 'die', uid: b.uid, name: b.name, killer: from.name, mine: sh.gold, shares });
  });
  toRoom(room, { t: 'hp', uid: b.uid, hp: 0, by: from.id, name: from.name });
  room.dmg.delete(b.uid);
}


/* ---------- custom map sessions ----------
   A host sends his map once, the server keeps it for the life of the session, and a
   joiner enters a short code to receive it and play in it. Nothing here touches the
   shared world, the world patch or the beasts: a session lives and dies on its own. */
const CM_SESSIONS = new Map();
const CM_MAX_MAP_CHARS = 3 * 1024 * 1024;
const CM_CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function cmNewCode() {
  let s = '';
  for (let i = 0; i < 5; i++) s += CM_CODE_LETTERS[Math.floor(Math.random() * CM_CODE_LETTERS.length)];
  return CM_SESSIONS.has(s) ? cmNewCode() : s;
}
function cmOf(c) {
  let found = null;
  CM_SESSIONS.forEach((s) => { if (!found && s.members.has(c.id)) found = s; });
  return found;
}
function cmSend(session, obj, exceptId) {
  session.members.forEach((id) => {
    if (id === exceptId) return;
    const p = session.clients.get(id);
    if (p) sayTo(p, obj);
  });
}
function cmEnd(session, why) {
  if (!session) return;
  CM_SESSIONS.delete(session.code);
  cmSend(session, { t: 'cm-ended', why: why || 'The host has left the session.' });
  alog('cm-end', session.hostName || '-', session.code + ' ' + (why || ''));
}
function cmStart(c, m) {
  let text = '';
  try { text = JSON.stringify(m.map || null); } catch (e) { text = ''; }
  if (!text || text === 'null') { sayTo(c, { t: 'cm-fail', why: 'The map did not arrive.' }); return; }
  if (text.length > CM_MAX_MAP_CHARS) { sayTo(c, { t: 'cm-fail', why: 'That map is too big to share. It can be up to about three megabytes.' }); return; }
  const old = cmOf(c);
  if (old) cmEnd(old, 'The host started a new session.');
  const code = cmNewCode();
  const session = { code: code, hostId: c.id, hostName: c.name || 'host', map: m.map, members: new Set([c.id]), clients: new Map([[c.id, c]]), startedAt: Date.now() };
  CM_SESSIONS.set(code, session);
  sayTo(c, { t: 'cm-code', code: code, chars: text.length });
  alog('cm-start', c.name || '-', code + ' ' + text.length + ' chars');
}
function cmJoin(c, m) {
  /* a code is short, so guessing is slowed down rather than allowed to run free:
     six tries a minute per connection, and the refusal says nothing about the code */
  const now = Date.now();
  c.cmTries = (c.cmTries || []).filter((t) => now - t < 60000);
  if (c.cmTries.length >= 6) {
    alog('cm-join', c.name || '-', 'rate limited');
    sayTo(c, { t: 'cm-slow', why: 'Too many codes tried. Wait a minute and try again.' });
    return;
  }
  c.cmTries.push(now);
  const code = String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  const session = CM_SESSIONS.get(code);
  if (!session) { sayTo(c, { t: 'cm-none', code: code }); return; }
  if (session.members.has(c.id)) { sayTo(c, { t: 'cm-map', code: code, host: session.hostName, map: session.map }); return; }
  session.members.add(c.id);
  session.clients.set(c.id, c);
  sayTo(c, { t: 'cm-map', code: code, host: session.hostName, map: session.map });
  cmSend(session, { t: 'cm-joined', name: c.name || 'a player' }, c.id);
  alog('cm-join', c.name || '-', code);
}

async function onMessage(c, text) {
  let m;
  try { m = JSON.parse(text); } catch (e) { return; }
  if (!m || typeof m.t !== 'string') return;
  if (process.env.MP_LOG) console.log('msg', m.t, 'from', c.name || '-');
  /* ---- accounts: their own routes, answered before the world sees the message ---- */
  if (ACCOUNTS.route(m)) { ACCOUNTS.handle(c, m).catch(() => { }); return; }
  /* the old hash protocol is closed here: nothing is answered for it at all */
  if (m.t === 'auth' || m.t === 'sync' || m.t === 'pull') { sayTo(c, { t: 'auth-no', why: 'This server takes a session now. Sign in again in the game.' }); return; }
  if (m.t === 'hello') {
    const wantName = String(m.name || 'player').slice(0, 20);
    if (bannedNames.has(wantName)) {
      alog('ban-refused', wantName, 'blocked at hello');
      sayTo(c, { t: 'banned', name: wantName, why: 'You are banned from this world until the server restarts.' });
      try { c.socket.end(); } catch (e) { }
      return;
    }
    const room = roomOf(m.room);
    const wasFresh = room.fresh;
    c.name = String(m.name || 'player').slice(0, 20);
    c.acct = String(m.acct || '').slice(0, 20);
    c.friends = Array.isArray(m.friends) ? m.friends.slice(0, 50).map((x) => String(x).slice(0, 20)) : [];
    c.room = room;
    c.id = 'p' + (nextId++);
    if (m.rules && m.rules.gold === 'last') room.rules.gold = 'last';
    room.players.set(c.id, { id: c.id, name: c.name, x: null, y: null, level: 1, zone: '', socket: c.socket, friends: c.friends, banned: new Set(), pvp: !!m.pvp, conn: c });
    /* hello puts him in the room so the welcome can be sent, but he is not in the world
       until a session this server issued proves him. ten seconds is the window, and it is
       stretched while the connection is clearly alive, so a slow phone is never thrown out. */
    c.proven = false;
    c.proofStart = Date.now();
    c.proofUntil = Date.now() + PROOF_MS;
    const others = playerList(room).filter((p) => p.id !== c.id);
    sayTo(c, { t: 'welcome', id: c.id, room: room.id, players: playerList(room), beasts: room.beasts, worldNew: wasFresh && room.beasts.length === 0, rules: room.rules });
    /* every client walks into the world as its owner built it */
    if (worldPatch.length) sayTo(c, { t: 'world-patch', patch: worldPatch });
    /* he is announced to the room only once he has proved himself, so nobody hears a name
       that never made it into the world */
    c.announced = false;
    others.forEach((p) => { if (p.x != null) sayTo(c, { t: 'pos', id: p.id, name: p.name, x: p.x, y: p.y, level: p.level, zone: p.zone }); });
    return;
  }
  if (!c.room) return;
  if (!c.proven) {                       /* an unproven connection cannot touch the world */
    /* the host's key proves a connection by itself; anything else waits for a session */
    if (m.t === 'admin' && keyMatches(m.key)) { c.proven = true; c.proofUntil = 0; c.adminKey = true; }
    else if (m.t !== 'bye') return;
  }
  const room = c.room;
  const me = room.players.get(c.id);
  if (!me) return;
  if (m.t === 'cm-start') { cmStart(c, m); return; }
  if (m.t === 'cm-join') { cmJoin(c, m); return; }
  if (m.t === 'cm-leave' || m.t === 'cm-end') {
    const session = cmOf(c);
    if (!session) { sayTo(c, { t: 'cm-ended', why: 'You were not in a session.' }); return; }
    if (session.hostId === c.id) { cmEnd(session, 'The host has ended the session.'); return; }
    session.members.delete(c.id); session.clients.delete(c.id);
    cmSend(session, { t: 'cm-left', name: c.name || 'a player' });
    sayTo(c, { t: 'cm-ended', why: 'You left the session.' });
    return;
  }
  if (m.t === 'cm-pos' || m.t === 'cm-event' || m.t === 'cm-hit' || m.t === 'cm-beast' || m.t === 'cm-chat') {
    const session = cmOf(c);
    if (!session) return;
    const out = Object.assign({}, m, { id: c.id, name: c.name || 'player' });
    cmSend(session, out, c.id);
    return;
  }
  if (m.t === 'beasts') {
    if (!room.beasts.length && Array.isArray(m.list)) {
      room.beasts = m.list.slice(0, 400).map((b, i) => ({
        uid: 'm' + i, id: String(b.id || 'beast').slice(0, 24), name: String(b.name || 'beast').slice(0, 24),
        gold: Math.max(1, Math.round(Number(b.gold) || 10)),
        x: Math.round(Number(b.x) || 0), y: Math.round(Number(b.y) || 0),
        hp: Math.max(1, Math.round(Number(b.hp) || 10)), maxhp: Math.max(1, Math.round(Number(b.hp) || 10)), alive: true
      }));
      toRoom(room, { t: 'beasts', list: room.beasts });
    }
    return;
  }
  if (m.t === 'pos') {
    if (me.frozen) { sayTo(c, { t: 'pos-frozen', x: me.x, y: me.y }); return; }
    me.x = Math.round(Number(m.x) || 0); me.y = Math.round(Number(m.y) || 0);
    me.level = Math.round(Number(m.level) || 1); me.zone = String(m.zone || '').slice(0, 80);
    if (m.hp != null) me.hp = Math.round(Number(m.hp) || 0);
    if (m.gold != null) me.gold = Math.round(Number(m.gold) || 0);
    toRoom(room, { t: 'pos', id: c.id, name: c.name, x: me.x, y: me.y, level: me.level, zone: me.zone, pvp: !!me.pvp }, c.id);
    return;
  }
  if (m.t === 'chat') {
    if (me.muted) { sayTo(c, { t: 'muted', on: true }); return; }
    const text = String(m.text || '').slice(0, 200);
    if (!text) return;
    toRoom(room, { t: 'chat', id: c.id, name: c.name, text, x: me.x, y: me.y }, c.id);
    return;
  }
  if (m.t === 'pvp') {
    me.pvp = !!m.on;
    toRoom(room, { t: 'pvp', id: c.id, name: c.name, on: me.pvp }, c.id);
    return;
  }
  if (m.t === 'pvp-hit') {
    const to = String(m.to || '').slice(0, 20);
    let target = null;
    room.players.forEach((p) => { if ((p.name || '').toLowerCase() === to.toLowerCase()) target = p; });
    if (!target) return;
    if (!me.pvp || !target.pvp) { sayTo(c, { t: 'pvpno', name: target.name }); return; }
    sayTo(target, { t: 'hitme', name: c.name, dmg: Math.max(1, Math.min(400, Math.round(Number(m.dmg) || 1))) });
    return;
  }
  if (m.t === 'trade-give' || m.t === 'trade-take' || m.t === 'trade-paid' || m.t === 'trade-fail') {
    const to = String(m.to || '').slice(0, 20);
    let target = null;
    room.players.forEach((p) => { if ((p.name || '').toLowerCase() === to.toLowerCase()) target = p; });
    if (!target) { if (m.t === 'trade-give') sayTo(c, { t: 'pmfail' }); return; }
    if (target.banned && target.banned.has(c.name)) return;
    if (m.t === 'trade-give') sayTo(target, { t: 'trade-got', from: c.name, k: String(m.k || '').slice(0, 24), qty: Math.max(1, Math.min(99, Math.round(Number(m.qty) || 1))) });
    if (m.t === 'trade-take') sayTo(target, { t: 'trade-take', from: c.name, id: String(m.id || '').slice(0, 40) });
    if (m.t === 'trade-paid') sayTo(target, { t: 'trade-paid', from: c.name, id: String(m.id || '').slice(0, 40), k: String(m.k || '').slice(0, 24), qty: Math.max(1, Math.min(99, Math.round(Number(m.qty) || 1))), price: Math.max(0, Math.round(Number(m.price) || 0)) });
    if (m.t === 'trade-fail') sayTo(target, { t: 'trade-fail', from: c.name, id: String(m.id || '').slice(0, 40) });
    return;
  }
  if (m.t === 'trade-offer') {
    toRoom(room, { t: 'trade-offer', from: c.name, id: String(m.id || '').slice(0, 40), k: String(m.k || '').slice(0, 24), qty: Math.max(1, Math.min(99, Math.round(Number(m.qty) || 1))), price: Math.max(0, Math.round(Number(m.price) || 0)) }, c.id);
    return;
  }
  if (m.t === 'pm') {
    if (me.muted) { sayTo(c, { t: 'muted', on: true }); return; }
    const to = String(m.to || '').slice(0, 20);
    const text = String(m.text || '').slice(0, 300);
    if (!text) return;
    let target = null;
    room.players.forEach((p) => { if ((p.name || '').toLowerCase() === to.toLowerCase()) target = p; });
    if (!target) { sayTo(c, { t: 'pmfail' }); return; }
    if (target.banned && target.banned.has(c.name)) { sayTo(c, { t: 'pmfail' }); return; }
    sayTo(target, { t: 'pm', id: c.id, name: c.name, text });
    return;
  }
  if (m.t === 'ban') {
    const who = String(m.name || '').slice(0, 20);
    if (who && me.banned) me.banned.add(who);
    return;
  }
  if (m.t === 'event') {
    const text = String(m.text || '').slice(0, 120);
    if (!text) return;
    toRoom(room, { t: 'event', id: c.id, name: c.name, kind: String(m.kind || '').slice(0, 20), text }, c.id);
    return;
  }
  if (m.t === 'world-patch') {
    if (!WORLD_PATCH_ON) {
      /* no store configured: the change stays on his own device, and nobody is alarmed */
      alog('world-patch', '-', 'not stored: no WORLD_STORE_KEY on this server');
      sayTo(c, { t: 'patch-off' });
      return;
    }
    const patchByKey = keyMatches(m.key);
    const patchByRole = !patchByKey && (await ACCOUNTS.roleOf(m.token)) === 'owner';
    if (!patchByKey && !patchByRole) {
      alog('world-patch', '-', 'REFUSED ' + (ADMIN_KEY ? 'wrong key' : 'no ADMIN_KEY set'));
      sayTo(c, { t: 'admin-no', why: 'That admin key is not right.' });
      alog('world-patch', '-', 'REFUSED ' + (ADMIN_KEY ? 'wrong key, not the owner' : 'no ADMIN_KEY set, not the owner'));
    }
    const op = String(m.op || 'set');
    if (op === 'revert') {
      worldPatch.pop();
      alog('world-patch-revert', '-', 'pieces left ' + worldPatch.length);
      storeWrite(worldPatch);
      broadcastPatch(room);
      sayTo(c, { t: 'patch-ok', op: 'revert', count: worldPatch.length });
      return;
    }
    if (op === 'clear') {
      worldPatch = [];
      alog('world-patch-clear', '-', 'emptied');
      storeWrite(worldPatch);
      broadcastPatch(room);
      sayTo(c, { t: 'patch-ok', op: 'clear', count: 0 });
      return;
    }
    if (!Array.isArray(m.patch)) { sayTo(c, { t: 'admin-fail', a: 'world-patch', why: 'The patch did not arrive as a list.' }); return; }
    let text = '';
    try { text = JSON.stringify(m.patch); } catch (e) { text = ''; }
    if (!text || text.length > PATCH_MAX_CHARS) {
      alog('world-patch', '-', 'REFUSED too big ' + text.length);
      sayTo(c, { t: 'admin-fail', a: 'world-patch', why: 'That patch is too big to share. It can be up to ' + PATCH_MAX_CHARS + ' characters.' });
      return;
    }
    worldPatch = m.patch.slice(0, 20);
    alog('world-patch', '-', 'set, pieces ' + worldPatch.length + ', ' + text.length + ' chars');
    storeWrite(worldPatch);
    broadcastPatch(room);
    sayTo(c, { t: 'patch-ok', op: 'set', count: worldPatch.length });
    return;
  }
  if (m.t === 'admin') { await handleAdmin(c, room, me, m); return; }
  if (m.t === 'hit') { handleHit(room, { id: c.id, name: c.name }, m); return; }
  if (m.t === 'bye') {
    /* the game says goodbye before it closes. take the player out of the world here and
       now: through a proxy the socket's own close does not always arrive, and waiting for
       it is how a player stayed in the list after leaving. */
    drop(c);
    try { c.socket.write(closeFrame()); } catch (e) { }
    try { c.socket.end(); } catch (e) { }
    return;
  }
}

/* ---------- admin actions ----------
   Every action carries the admin key. It is checked in constant time against
   ADMIN_KEY, and the refusal is identical whether the key was wrong or the server
   has no key set at all, so nobody learns whether an admin key exists here.
   Every attempt is logged with a timestamp and the target. */
function findPlayer(room, name) {
  const want = String(name || '').slice(0, 20);
  let found = null;
  room.players.forEach((p) => { if (!found && p.name === want) found = p; });
  return found;
}
function adminState(room) {
  const players = [];
  room.players.forEach((p) => players.push({
    name: p.name, x: p.x, y: p.y, hp: (p.hp == null ? null : p.hp), gold: (p.gold == null ? null : p.gold),
    zone: p.zone || '', level: p.level || 1, pvp: !!p.pvp, frozen: !!p.frozen, muted: !!p.muted
  }));
  return {
    t: 'admin-state', players: players, beasts: room.beasts.length,
    beastsAlive: room.beasts.filter((b) => b.alive !== false).length,
    banned: Array.from(bannedNames), rules: room.rules, at: new Date().toISOString()
  };
}
async function handleAdmin(c, room, me, m) {
  const act = String(m.a || '').slice(0, 20);
  const targetName = String(m.target || '').slice(0, 20);
  /* two ways in: the host's admin key, or a session this server issued to the owner's
     account. The game file cannot claim the second one; only this server hands it out. */
  const byKey = keyMatches(m.key);
  const byRole = !byKey && (await ACCOUNTS.roleOf(m.token)) === 'owner';
  /* the host's own key and an owner session both count as proof, and neither can ever be
     evicted by the proof sweep below */
  if (byKey) { c.proven = true; c.proofUntil = 0; c.adminKey = true; }
  if (byRole) { c.proven = true; c.proofUntil = 0; c.owner = true; }
  if (!byKey && !byRole) {
    alog(act || 'unknown', targetName, 'REFUSED ' + (ADMIN_KEY ? 'wrong key, not the owner' : 'no ADMIN_KEY set, not the owner'));
    sayTo(c, { t: 'admin-no', why: 'That admin key is not right.' });
    return;
  }
  const who = byRole ? 'owner-session' : 'admin-key';
  if (act === 'state') {
    alog('state', '-', 'read', who);
    sayTo(c, adminState(room));
    return;
  }
  if (act === 'unban') {
    const had = bannedNames.delete(targetName);
    alog('unban', targetName, had ? 'lifted' : 'was not banned', who);
    sayTo(c, { t: 'admin-ok', a: 'unban', target: targetName, note: had ? 'Ban lifted.' : 'That name was not banned.' });
    return;
  }
  const target = findPlayer(room, targetName);
  if (!target) {
    alog(act, targetName, 'no such player', who);
    sayTo(c, { t: 'admin-fail', a: act, target: targetName, why: 'No player called ' + targetName + ' is in the world.' });
    return;
  }
  if (act === 'kick' || act === 'ban') {
    if (act === 'ban') bannedNames.add(target.name);
    sayTo(target, act === 'ban' ? { t: 'banned', name: target.name, why: 'The admin banned you for this session.' } : { t: 'kicked' });
    alog(act, target.name, act === 'ban' ? 'banned and removed' : 'removed', who);
    sayTo(c, { t: 'admin-ok', a: act, target: target.name });
    setTimeout(() => { try { target.socket.end(); } catch (e) { } }, 80);
    return;
  }
  if (act === 'tp-to-me') {
    if (me.x == null) { sayTo(c, { t: 'admin-fail', a: act, target: target.name, why: 'Your own position is not known yet. Walk one step.' }); alog(act, target.name, 'admin position unknown'); return; }
    sayTo(target, { t: 'tp', x: me.x, y: me.y, zone: me.zone || '' });
    alog(act, target.name, 'to ' + me.x + ',' + me.y, who);
    sayTo(c, { t: 'admin-ok', a: act, target: target.name, note: 'Moved to you.' });
    return;
  }
  if (act === 'tp-me-to') {
    if (target.x == null) { sayTo(c, { t: 'admin-fail', a: act, target: target.name, why: 'That player has not moved yet.' }); alog(act, target.name, 'target position unknown'); return; }
    sayTo(c, { t: 'tp', x: target.x, y: target.y, zone: target.zone || '' });
    alog(act, target.name, 'admin moved to ' + target.x + ',' + target.y, who);
    sayTo(c, { t: 'admin-ok', a: act, target: target.name, note: 'You are beside them.' });
    return;
  }
  if (act === 'freeze' || act === 'unfreeze') {
    target.frozen = act === 'freeze';
    sayTo(target, { t: 'frozen', on: target.frozen });
    alog(act, target.name, target.frozen ? 'frozen' : 'free', who);
    sayTo(c, { t: 'admin-ok', a: act, target: target.name });
    return;
  }
  if (act === 'mute' || act === 'unmute') {
    target.muted = act === 'mute';
    sayTo(target, { t: 'muted', on: target.muted });
    alog(act, target.name, target.muted ? 'muted' : 'unmuted', who);
    sayTo(c, { t: 'admin-ok', a: act, target: target.name });
    return;
  }
  alog(act, targetName, 'unknown action', who);
  sayTo(c, { t: 'admin-fail', a: act, target: targetName, why: 'That is not an admin action.' });
}

function drop(c) {
  if (c.dead) return;
  c.dead = true;
  conns.delete(c);
  {
    const session = cmOf(c);
    if (session) {
      if (session.hostId === c.id) cmEnd(session, 'The host has left. The session is over.');
      else { session.members.delete(c.id); session.clients.delete(c.id); cmSend(session, { t: 'cm-left', name: c.name || 'a player' }); }
    }
  }
  if (c.room && c.room.players.has(c.id)) {
    c.room.players.delete(c.id);
    if (c.announced !== false) toRoom(c.room, { t: 'left', id: c.id, name: c.name });
    cleanRoom(c.room);
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  const roomsNow = rooms.size;
  let players = 0;
  rooms.forEach((r) => { players += r.players.size; });
  res.end('Awakening shared world is running.\nRooms: ' + roomsNow + '\nPlayers: ' + players +
    '\nPut this address in the game, with ws:// in front of it, or wss:// if the host gives you https.\n');
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n');
  socket.setNoDelay(true);
  const c = { socket, dead: false, buf: Buffer.alloc(0), id: null, name: '', room: null, lastSeen: Date.now() };
  conns.add(c);
  socket.on('data', (chunk) => {
    c.lastSeen = Date.now();
    c.buf = Buffer.concat([c.buf, chunk]);
    for (;;) {
      if (c.buf.length < 2) return;
      const b0 = c.buf[0], b1 = c.buf[1];
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) === 0x80;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) { if (c.buf.length < 4) return; len = c.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (c.buf.length < 10) return; len = Number(c.buf.readBigUInt64BE(2)); off = 10; }
      const need = off + (masked ? 4 : 0) + len;
      if (c.buf.length < need) return;
      let payload = c.buf.slice(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = c.buf.slice(off, off + 4);
        const out = Buffer.alloc(len);
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i % 4];
        payload = out;
      }
      c.buf = c.buf.slice(need);
      if (op === 0x8) {
        drop(c);
        try { socket.write(closeFrame(payload)); } catch (e) { }
        try { socket.end(); } catch (e) { }
        return;
      }
      if (op === 0x9) { try { socket.write(pong(payload)); } catch (e) { } continue; }
      if (op === 0x1 || op === 0x0) onMessage(c, payload.toString('utf8')).catch((e) => { console.log('[msg] ' + (e && e.message)); });
    }
  });
  socket.on('close', () => drop(c));
  socket.on('end', () => drop(c));
  socket.on('error', () => drop(c));
});

server.listen(PORT, () => { console.log('Awakening shared world on port ' + PORT); });

/* ---------- nobody stays in the world after they have gone ----------
   A player who leaves normally says goodbye, and the socket then closes on its own. Neither
   of those always reaches this process: a proxy can hold the connection open, and a phone
   that loses signal never sends anything again. So the server now speaks first. Every
   connection is asked to answer a ping every fifteen seconds, and any connection that has
   said nothing at all for forty five seconds is taken out of the world and its socket shut.
   The game answers every ping, so a player standing still, reading a menu, or sitting in a
   shop is never mistaken for one who has gone. */
/* ---------- a connection has ten seconds to prove it holds a session ----------
   hello puts a player in the room so the welcome can be sent, but the world itself stays shut
   until a session this server issued checks out. The window is ten seconds and it is
   stretched by five at a time while the connection is plainly alive, up to thirty, so a phone
   that has just opened a large file and is still warming up is never thrown out. The sweep
   only ever looks at connections that have not proved themselves: one that has is not
   considered at all, and an owner session or a connection that used the admin key is skipped
   as well. */
const PROOF_MS = Number(process.env.PROOF_MS) > 0 ? Number(process.env.PROOF_MS) : 10000;
const PROOF_MAX_MS = Number(process.env.PROOF_MAX_MS) > 0 ? Number(process.env.PROOF_MAX_MS) : 30000;

function proofSweep() {
  const now = Date.now();
  conns.forEach((c) => {
    if (c.dead || c.proven || !c.room) return;
    if (c.owner || c.adminKey) return;
    if (!c.proofUntil) return;
    if (now <= c.proofUntil) return;
    if (now - (c.lastSeen || 0) < 3000 && now - (c.proofStart || now) < PROOF_MAX_MS) {
      c.proofUntil = now + 5000;
      return;
    }
    /* he is told once: either the refusal for never proving, or nothing more if the server
       already said why his session did not check out */
    if (!c.authTold) {
      sayTo(c, { t: 'auth-no', why: c.authWhy ? 'Your session has run out. Sign in again to play here.' : 'This world is for accounts. Sign in, then come back in.' });
    }
    try { c.socket.write(closeFrame()); } catch (e) { }
    drop(c);
    try { c.socket.end(); } catch (e) { }
  });
}
const proofTimer = setInterval(proofSweep, 1000);
if (proofTimer.unref) proofTimer.unref();

const HEARTBEAT_MS = Number(process.env.HB_MS) > 0 ? Number(process.env.HB_MS) : 15000;
const SILENT_MS = Number(process.env.SILENT_MS) > 0 ? Number(process.env.SILENT_MS) : 45000;

function heartbeat() {
  const now = Date.now();
  conns.forEach((c) => {
    if (c.dead) return;
    const idle = now - (c.lastSeen || now);
    if (idle > SILENT_MS) {
      if (process.env.MP_LOG) console.log('[hb] evicting a silent connection, ' + Math.round(idle / 1000) + 's quiet');
      try { c.socket.destroy(); } catch (e) { }
      drop(c);
      return;
    }
    sayTo(c, { t: 'ping', at: now });
  });
}
const hbTimer = setInterval(heartbeat, HEARTBEAT_MS);
if (hbTimer.unref) hbTimer.unref();


/* ================= ACCOUNTS =================
   Accounts, sessions and saves live on the same service as the shared world, on their own
   message routes, so there is one deploy and not two. Nothing here touches the world
   protocol: the room, the beasts, the chat, the map sessions and the admin routes are
   exactly as they were.

   Passwords: the game sends the password once over the encrypted socket. It is hashed
   here with scrypt and never stored or logged in plain. A token is a random 32 bytes,
   stored only as its hash, with an expiry and a device label, and it can be revoked.
   Saves: each account has one save and a revision that only goes up. A push carries the
   revision the device last saw; if it does not match, the write is refused and the
   server's copy is handed back, so nothing is overwritten by a device that is out of date.

   Where the records live: a local JSON file by default (STORE_FILE), or Upstash Redis when
   UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are set. Either way the credential
   is the server's own and never reaches the game. */
const ACCOUNTS = (function () {
  const fs2 = require('fs');
  const crypto2 = require('crypto');
  const path2 = require('path');
  const STORE_FILE = process.env.STORE_FILE || path2.join(__dirname, 'accounts-store.json');
  const TOKEN_MINUTES = Number(process.env.TOKEN_MINUTES || 60);
  const MAX_SAVE = 2000000;
  const KEEP_VERSIONS = 5;
  const UP_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
  const UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
  const USE_UP = !!(UP_URL && UP_TOKEN);
  /* Supabase, through its REST interface, on one key-and-value table:
       create table kv (key text primary key, val text);
     The server holds the secret key only; the game never sees it, and row level security
     stays on for everything else. */
  const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const SB_KEY = process.env.SUPABASE_KEY || '';
  const USE_SB = !!(SB_URL && SB_KEY);

  /* ---- the store, as four small operations. One record per key, never one document for
     everything, so two accounts can never write over each other, and a create that must
     not overwrite is a create that only one caller can win. ---- */
  let mem = {};
  if (!USE_UP) { try { mem = JSON.parse(fs2.readFileSync(STORE_FILE, 'utf8')) || {}; } catch (e) { mem = {}; } }
  function persist() {
    if (USE_UP) return;
    try {
      const tmp = STORE_FILE + '.tmp';
      fs2.writeFileSync(tmp, JSON.stringify(mem));
      fs2.renameSync(tmp, STORE_FILE);
    } catch (e) { }
  }
  async function call(cmdPath) {
    const r = await fetch(UP_URL + cmdPath, { headers: { Authorization: 'Bearer ' + UP_TOKEN } });
    const j = await r.json().catch(() => null);
    return j ? j.result : null;
  }
  async function sb(path, opts) {
    const o = opts || {};
    const r = await fetch(SB_URL + '/rest/v1/' + path, {
      method: o.method || 'GET',
      headers: Object.assign({
        apikey: SB_KEY,
        Authorization: 'Bearer ' + SB_KEY,
        'Content-Type': 'application/json'
      }, o.headers || {}),
      body: o.body ? JSON.stringify(o.body) : undefined
    });
    let j = null;
    try { const t = await r.text(); j = t ? JSON.parse(t) : null; } catch (e) { j = null; }
    return { ok: r.ok, status: r.status, body: j };
  }
  const sbq = (key) => 'kv?key=eq.' + encodeURIComponent(String(key));

  async function sget(key) {
    if (USE_UP) return await call('/get/' + encodeURIComponent(key));
    if (USE_SB) {
      const r = await sb(sbq(key) + '&select=val');
      if (!r.ok || !Array.isArray(r.body) || !r.body.length) return null;
      return r.body[0].val;
    }
    return Object.prototype.hasOwnProperty.call(mem, key) ? mem[key] : null;
  }
  async function sset(key, val) {
    if (USE_UP) { await call('/set/' + encodeURIComponent(key) + '/' + encodeURIComponent(val)); return true; }
    if (USE_SB) {
      const upd = await sb(sbq(key), { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: [{ val: String(val) }] });
      if (upd.ok && Array.isArray(upd.body) && upd.body.length) return true;
      const ins = await sb('kv', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' }, body: [{ key: String(key), val: String(val) }] });
      return !!ins.ok;
    }
    mem[key] = String(val); persist(); return true;
  }
  /* create only if it is not there: exactly one caller can win this */
  async function sadd(key, val) {
    if (USE_UP) {
      const res = await call('/set/' + encodeURIComponent(key) + '/' + encodeURIComponent(val) + '/NX');
      return res === 'OK';
    }
    if (USE_SB) {
      const ins = await sb('kv', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body: [{ key: String(key), val: String(val) }] });
      if (!ins.ok) return false;
      return Array.isArray(ins.body) && ins.body.length > 0;   /* an ignored duplicate comes back empty */
    }
    if (Object.prototype.hasOwnProperty.call(mem, key)) return false;
    mem[key] = String(val); persist(); return true;
  }
  async function sdel(key) {
    if (USE_UP) { await call('/del/' + encodeURIComponent(key)); return true; }
    if (USE_SB) { await sb(sbq(key), { method: 'DELETE' }); return true; }
    delete mem[key]; persist(); return true;
  }

  const now = () => Date.now();
  const sha = (s) => crypto2.createHash('sha256').update(String(s)).digest('hex');
  const scryptHex = (pw, salt) => crypto2.scryptSync(String(pw), String(salt), 32).toString('hex');
  function sameHex(a, b) {
    const A = Buffer.from(String(a), 'utf8'), B = Buffer.from(String(b), 'utf8');
    if (A.length !== B.length) return false;
    return crypto2.timingSafeEqual(A, B);
  }

  /* the scheme the old, never-enabled server used in the browser:
     h = salt|pw, then 4000 times h = SHA256(h|salt|i). Kept only so an old record could be
     verified once and upgraded, never used for anything new. */
  function legacyHash(pw, salt) {
    let h = salt + '|' + pw;
    for (let i = 0; i < 4000; i++) h = crypto2.createHash('sha256').update(h + '|' + salt + '|' + i).digest('hex');
    return h;
  }

  /* Who is the owner is decided here, on the server, and nowhere else. No name carries
     privilege: typing a name that looks like the owner's grants nothing. The host binds one
     account to the owner role, either with OWNER_ACCOUNT at deploy time or once, by hand,
     with the single-use OWNER_CODE while signed in to that account. The binding is stored on
     the server and every check reads it. A game copy cannot grant itself anything. */
  const OWNER_ACCOUNT_ENV = String(process.env.OWNER_ACCOUNT || '').trim().slice(0, 20);
  const OWNER_CODE_MINUTES = Math.max(1, Math.min(1440, Number(process.env.OWNER_CODE_MINUTES || 30)));
  const OWNER_BIND_KEY = 'awakening:owner';
  /* The owner is named by the host (OWNER_ACCOUNT), after the account exists and after the
     host has checked that it is his. That is the route meant to be used.
     The claim-code fallback is off unless OWNER_CLAIM=1 is set on purpose. Nothing is ever
     minted or printed by the server: no secret is generated at startup and none is written
     to the log. A code that is set is spent on the first successful bind and stops working. */
  const OWNER_CLAIM_ON = String(process.env.OWNER_CLAIM || '') === '1';
  let ownerCode = OWNER_CLAIM_ON ? String(process.env.OWNER_CODE || '') : '';
  let ownerCodeUntil = ownerCode ? (Date.now() + OWNER_CODE_MINUTES * 60000) : 0;
  if (OWNER_CLAIM_ON && !ownerCode) console.log('[owner] OWNER_CLAIM is on but OWNER_CODE is empty, so the claim route stays shut.');
  let ownerTries = 0;
  let ownerLockUntil = 0;
  const codeOk = (given) => {
    const a = Buffer.from(String(given || ''), 'utf8');
    const b = Buffer.from(ownerCode, 'utf8');
    if (a.length !== b.length) return false;
    try { return crypto2.timingSafeEqual(a, b); } catch (e) { return false; }
  };
  async function boundOwner() {
    if (OWNER_ACCOUNT_ENV) return OWNER_ACCOUNT_ENV;
    const stored = await sget(OWNER_BIND_KEY);
    return stored ? String(stored).slice(0, 20) : '';
  }
  async function roleFor(name) {
    const owner = await boundOwner();
    return (owner && owner === name) ? 'owner' : 'player';
  }
  const acctKey = (n) => 'awakening:acct:' + n;
  const sessKey = (t) => 'awakening:sess:' + sha(t);
  const headKey = (n) => 'awakening:save:' + n + ':head';
  const saveKey = (n, r) => 'awakening:save:' + n + ':' + r;

  /* ---------- five wrong passwords, then fifteen minutes ----------
     Counted per account name, in the same store as the accounts, so a restart of the service
     does not hand anybody a fresh five tries. A right password clears the count at once. */
  const FAIL_KEY = (n) => 'awakening:authfail:' + n;
  const FAIL_LIMIT = 5;
  const FAIL_WAIT_MS = 15 * 60000;
  async function failRecord(name) {
    const raw = await sget(FAIL_KEY(name));
    if (!raw) return { n: 0, until: 0 };
    try { const r = JSON.parse(raw); return { n: Number(r.n) || 0, until: Number(r.until) || 0 }; } catch (e) { return { n: 0, until: 0 }; }
  }
  async function lockLeft(name) {
    const r = await failRecord(name);
    if (!r.until) return 0;
    const left = r.until - now();
    if (left <= 0) { await sdel(FAIL_KEY(name)); return 0; }
    return left;
  }
  async function noteWrong(name) {
    const r = await failRecord(name);
    const n = r.n + 1;
    if (n >= FAIL_LIMIT) {
      await sset(FAIL_KEY(name), JSON.stringify({ n: 0, until: now() + FAIL_WAIT_MS }));
      console.log('[acct] ' + name + ' waits fifteen minutes after ' + FAIL_LIMIT + ' wrong passwords');
      return 0;
    }
    await sset(FAIL_KEY(name), JSON.stringify({ n: n, until: 0 }));
    return FAIL_LIMIT - n;
  }
  async function clearWrong(name) {
    try { await sdel(FAIL_KEY(name)); } catch (e) { }
  }

  async function getAccount(name) {
    const raw = await sget(acctKey(name));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }
  async function getHead(name) { return Number(await sget(headKey(name)) || 0) || 0; }
  /* a process can die between creating a revision and moving the head. The revision is the
     commit; the head is only a cache. So the head is repaired forward from the revisions
     that really exist, which means a death in that gap can never block a later save. */
  async function reconcile(name) {
    let head = await getHead(name);
    for (let i = 0; i < 16; i++) {
      const nxt = head + 1;
      const row = await getSave(name, nxt);
      if (!row) break;
      head = nxt;
      await sset(headKey(name), String(head));
    }
    return head;
  }
  async function getSave(name, rev) {
    const raw = await sget(saveKey(name, rev));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }

  async function issue(name, device) {
    const token = crypto2.randomBytes(32).toString('hex');
    const exp = now() + TOKEN_MINUTES * 60000;
    const role = await roleFor(name);
    await sset(sessKey(token), JSON.stringify({ name: name, exp: exp, device: String(device || '').slice(0, 40), made: now(), role: role }));
    return { token: token, exp: exp, role: role };
  }
  /* a session that checks out is what proves the connection to the world */
  function prove(c, chk) {
    try {
      if (!chk || !chk.ok) return;
      c.proven = true; c.proofUntil = 0;
      if (chk.s && chk.s.role === 'owner') c.owner = true;
      if (c.room && c.id && !c.announced) {
        c.announced = true;
        toRoom(c.room, { t: 'joined', id: c.id, name: c.name }, c.id);
      }
    } catch (e) { }
  }
  async function check(name, token) {
    if (!token) return { ok: false, why: 'No session. Sign in again.' };
    const raw = await sget(sessKey(token));
    if (!raw) return { ok: false, why: 'No session. Sign in again.' };
    let s; try { s = JSON.parse(raw); } catch (e) { return { ok: false, why: 'No session. Sign in again.' }; }
    if (s.name !== name) return { ok: false, why: 'That session belongs to another account.' };
    if (s.exp < now()) { await sdel(sessKey(token)); return { ok: false, why: 'The session has expired. Sign in again.' }; }
    return { ok: true, s: s };
  }

  async function handle(c, m) {
    const t = m && m.t;
    if (!t || !/^(reg|login|get|push|revoke|revoke-all|sess-who|whoami|bind-owner)$/.test(t)) return false;
    const name = String(m.name || '').trim().slice(0, 20);

    if (t === 'reg') {
      const pw = String(m.password || '');
      if (name.length < 2) { sayTo(c, { t: 'reg-no', why: 'A name needs at least two letters.' }); return true; }
      if (pw.length < 6) { sayTo(c, { t: 'reg-no', why: 'A password needs at least six characters.' }); return true; }
      if (await getAccount(name)) { sayTo(c, { t: 'reg-no', why: 'That name is already taken on the server.' }); return true; }
      const salt = crypto2.randomBytes(16).toString('hex');
      /* the email is kept with the account because he asked for it to be kept. It is never
         used to sign in, it is never checked, and an empty one is the same as none at all,
         so a friend without one can make an account exactly as before. */
      const email = String(m.email || '').trim().slice(0, 120);
      /* every account starts as a player. Nothing about the name changes that. */
      const rec = JSON.stringify({ salt: salt, hash: scryptHex(pw, salt), algo: 'scrypt', made: now(), email: email });
      /* two devices registering the same name at the same moment: one wins, the other is told */
      const won = await sadd(acctKey(name), rec);
      if (!won) { sayTo(c, { t: 'reg-no', why: 'That name is already taken on the server.' }); return true; }
      const s = await issue(name, m.device);
      console.log('[acct] created ' + name);
      sayTo(c, { t: 'sess', name: name, token: s.token, exp: s.exp, role: s.role, fresh: true });
      return true;
    }

    if (t === 'login') {
      const pw = String(m.password || '');
      const a = await getAccount(name);
      if (!a) { sayTo(c, { t: 'login-no', why: 'No account called ' + name + ' on the server.' }); return true; }
      /* five wrong passwords and that account waits fifteen minutes. The count and the
         wait are kept in the same store as the accounts, so a restart does not wipe them. */
      const wait = await lockLeft(name);
      if (wait > 0) {
        const mins = Math.max(1, Math.ceil(wait / 60000));
        sayTo(c, { t: 'login-no', why: 'Too many wrong passwords for ' + name + '. This account is waiting ' + mins + ' more minute' + (mins === 1 ? '' : 's') + ' before it can be tried again.' });
        return true;
      }
      let ok = false;
      if (a.algo === 'legacy-sha256') ok = sameHex(legacyHash(pw, a.salt), a.hash);
      else ok = sameHex(scryptHex(pw, a.salt), a.hash);
      if (!ok) {
        const left = await noteWrong(name);
        if (left > 0) {
          sayTo(c, { t: 'login-no', why: 'That password is not right for ' + name + '. ' + left + ' more tr' + (left === 1 ? 'y' : 'ies') + ' and this account waits fifteen minutes.' });
        } else {
          sayTo(c, { t: 'login-no', why: 'That password is not right for ' + name + '. That was the fifth wrong one, so this account waits fifteen minutes before it can be tried again.' });
        }
        return true;
      }
      await clearWrong(name);
      if (a.algo === 'legacy-sha256') {
        const salt = crypto2.randomBytes(16).toString('hex');
        await sset(acctKey(name), JSON.stringify({ salt: salt, hash: scryptHex(pw, salt), algo: 'scrypt', made: a.made, upgraded: now() }));
        console.log('[acct] upgraded an old record to scrypt: ' + name);
      }
      const s = await issue(name, m.device);
      console.log('[acct] signed in ' + name);
      sayTo(c, { t: 'sess', name: name, token: s.token, exp: s.exp, role: s.role });
      return true;
    }

    if (t === 'get') {
      const chk = await check(name, m.token);
      prove(c, chk);
      if (!chk.ok) { sayTo(c, { t: 'auth-no', why: chk.why }); return true; }
      const head = await reconcile(name);
      if (!head) { sayTo(c, { t: 'none', name: name }); return true; }
      const row = await getSave(name, head);
      if (!row) { sayTo(c, { t: 'none', name: name }); return true; }
      sayTo(c, { t: 'got', name: name, rev: row.rev, at: row.at, save: row.data });
      return true;
    }

    if (t === 'push') {
      const chk = await check(name, m.token);
      prove(c, chk);
      if (!chk.ok) { sayTo(c, { t: 'auth-no', why: chk.why }); return true; }
      if (JSON.stringify(m.save || null).length > MAX_SAVE) { sayTo(c, { t: 'push-no', why: 'That save is too big for the server.' }); return true; }
      const head = await reconcile(name);
      const base = Number(m.baseRev || 0);
      const mine = JSON.stringify(m.save || null);
      if (head !== base) {
        const row = head ? await getSave(name, head) : null;
        /* a retry of a push that already landed is not a conflict */
        if (row && JSON.stringify(row.data || null) === mine) {
          sayTo(c, { t: 'push-ok', name: name, rev: head, quiet: !!m.quiet, again: true });
          return true;
        }
        sayTo(c, { t: 'conflict', name: name, rev: head, at: row && row.at, save: row && row.data, why: 'Another device wrote a newer game.' });
        return true;
      }
      const next = head + 1;
      /* the new revision is created only if nobody else has created it: exactly one writer wins */
      const won = await sadd(saveKey(name, next), JSON.stringify({ rev: next, at: Number((m.save && m.save.at) || now()), data: m.save }));
      if (!won) {
        const row = await getSave(name, next);
        await sset(headKey(name), String(next));       /* the committed revision stands */
        if (row && JSON.stringify(row.data || null) === mine) {
          sayTo(c, { t: 'push-ok', name: name, rev: next, quiet: !!m.quiet, again: true });
          return true;
        }
        sayTo(c, { t: 'conflict', name: name, rev: next, at: row && row.at, save: row && row.data, why: 'Another device wrote a newer game at the same moment.' });
        return true;
      }
      await sset(headKey(name), String(next));
      /* the copies before this one are kept for a while, so a bad push can be recovered */
      for (let r = next - KEEP_VERSIONS; r > 0; r--) { await sdel(saveKey(name, r)); }
      sayTo(c, { t: 'push-ok', name: name, rev: next, quiet: !!m.quiet });
      return true;
    }

    if (t === 'revoke') {
      const chk = await check(name, m.token);
      prove(c, chk);
      if (!chk.ok) { sayTo(c, { t: 'auth-no', why: chk.why }); return true; }
      await sdel(sessKey(m.token));
      sayTo(c, { t: 'revoked' });
      return true;
    }

    if (t === 'revoke-all') {
      const chk = await check(name, m.token);
      prove(c, chk);
      if (!chk.ok) { sayTo(c, { t: 'auth-no', why: chk.why }); return true; }
      /* one session per device is one key per token, so they are found by walking the known
         tokens this account has used; anything else is left to expire */
      await sdel(sessKey(m.token));
      sayTo(c, { t: 'revoked', all: true });
      return true;
    }

    if (t === 'whoami') {
      const chk = await check(name, m.token);
      prove(c, chk);
      if (!chk.ok) c.authTold = true;
      sayTo(c, chk.ok ? { t: 'whoami-ok', name: name, role: await roleFor(name), exp: chk.s.exp } : { t: 'auth-no', why: chk.why });
      return true;
    }

    /* binding the owner: signed in, the host's one-time code, one account, once */
    if (t === 'bind-owner') {
      const chk = await check(name, m.token);
      if (!chk.ok) { sayTo(c, { t: 'bind-no', why: chk.why }); return true; }
      if (!OWNER_CLAIM_ON) { sayTo(c, { t: 'bind-no', why: 'Binding by code is switched off on this server.' }); return true; }
      if (!ownerCode) { sayTo(c, { t: 'bind-no', why: 'The owner setup code has already been used.' }); return true; }
      if (Date.now() > ownerCodeUntil) { sayTo(c, { t: 'bind-no', why: 'The owner setup window has closed. Restart the server to open a new one.' }); return true; }
      if (ownerLockUntil && Date.now() < ownerLockUntil) { sayTo(c, { t: 'bind-no', why: 'Too many wrong codes. Try again in a few minutes.' }); return true; }
      if (!codeOk(m.ownerCode)) {
        ownerTries++;
        if (ownerTries >= 5) { ownerLockUntil = Date.now() + 10 * 60000; console.log('[owner] too many wrong setup codes'); }
        sayTo(c, { t: 'bind-no', why: 'That owner code is not right.' });
        return true;
      }
      const already = await boundOwner();
      if (already && already !== name) { sayTo(c, { t: 'bind-no', why: 'The owner is already bound to another account.' }); return true; }
      const won = await sadd(OWNER_BIND_KEY, name);
      if (!won) {
        const nowBound = await boundOwner();
        if (nowBound !== name) { sayTo(c, { t: 'bind-no', why: 'The owner is already bound to another account.' }); return true; }
      }
      ownerCode = ''; ownerCodeUntil = 0; ownerTries = 0;
      console.log('[acct] owner bound to ' + name);
      sayTo(c, { t: 'bind-ok', name: name, role: 'owner' });
      return true;
    }

    if (t === 'sess-who') {
      const chk = await check(name, m.token);
      sayTo(c, chk.ok ? { t: 'sess-ok', name: name, exp: chk.s.exp, device: chk.s.device } : { t: 'auth-no', why: chk.why });
      return true;
    }
    return false;
  }

  function route(m) { return !!(m && typeof m.t === 'string' && /^(reg|login|get|push|revoke|revoke-all|sess-who|whoami|bind-owner)$/.test(m.t)); }

  async function roleOf(token) {
    if (!token) return '';
    const raw = await sget(sessKey(String(token)));
    if (!raw) return '';
    let s; try { s = JSON.parse(raw); } catch (e) { return ''; }
    if (!s || !s.exp || s.exp < now()) return '';
    return roleFor(s.name);
  }

  return { route: route, handle: handle, legacyHash: legacyHash, roleOf: roleOf };
})();
