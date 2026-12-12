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
function alog(action, target, result) {
  console.log('[admin] ' + new Date().toISOString() + ' ' + action + ' target ' + (target || '-') + ' ' + (result || 'ok'));
}
/* accounts that follow the player between phones.
   Set SUPABASE_URL and SUPABASE_KEY in the host's environment, and make these two tables
   in the Supabase SQL editor:
     create table if not exists accounts (name text primary key, salt text not null, hash text not null, made bigint);
     create table if not exists saves (name text primary key, at bigint, data jsonb);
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
    if (obj.name && p.banned && p.banned.has(obj.name)) return;
    sayTo(p, obj);
  });
}
function playerList(room) {
  const out = [];
  room.players.forEach((p, id) => out.push({ id, name: p.name, x: p.x, y: p.y, level: p.level, zone: p.zone, friends: p.friends || [], pvp: !!p.pvp }));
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

function onMessage(c, text) {
  let m;
  try { m = JSON.parse(text); } catch (e) { return; }
  if (!m || typeof m.t !== 'string') return;
  if (process.env.MP_LOG) console.log('msg', m.t, 'from', c.name || '-');
  if (m.t === 'auth' || m.t === 'sync' || m.t === 'pull') { handleDb(c, m); return; }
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
    room.players.set(c.id, { id: c.id, name: c.name, x: null, y: null, level: 1, zone: '', socket: c.socket, friends: c.friends, banned: new Set(), pvp: !!m.pvp });
    const others = playerList(room).filter((p) => p.id !== c.id);
    sayTo(c, { t: 'welcome', id: c.id, room: room.id, players: playerList(room), beasts: room.beasts, worldNew: wasFresh && room.beasts.length === 0, rules: room.rules });
    /* every client walks into the world as its owner built it */
    if (worldPatch.length) sayTo(c, { t: 'world-patch', patch: worldPatch });
    toRoom(room, { t: 'joined', id: c.id, name: c.name }, c.id);
    others.forEach((p) => { if (p.x != null) sayTo(c, { t: 'pos', id: p.id, name: p.name, x: p.x, y: p.y, level: p.level, zone: p.zone }); });
    return;
  }
  if (!c.room) return;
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
    if (!keyMatches(m.key)) {
      alog('world-patch', '-', 'REFUSED ' + (ADMIN_KEY ? 'wrong key' : 'no ADMIN_KEY set'));
      sayTo(c, { t: 'admin-no', why: 'That admin key is not right.' });
      return;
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
  if (m.t === 'admin') { handleAdmin(c, room, me, m); return; }
  if (m.t === 'hit') { handleHit(room, { id: c.id, name: c.name }, m); return; }
  if (m.t === 'bye') { try { c.socket.end(); } catch (e) { } return; }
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
function handleAdmin(c, room, me, m) {
  const act = String(m.a || '').slice(0, 20);
  const targetName = String(m.target || '').slice(0, 20);
  if (!keyMatches(m.key)) {
    alog(act || 'unknown', targetName, ADMIN_KEY ? 'REFUSED wrong key' : 'REFUSED no ADMIN_KEY set');
    sayTo(c, { t: 'admin-no', why: 'That admin key is not right.' });
    return;
  }
  if (act === 'state') {
    alog('state', '-', 'read');
    sayTo(c, adminState(room));
    return;
  }
  if (act === 'unban') {
    const had = bannedNames.delete(targetName);
    alog('unban', targetName, had ? 'lifted' : 'was not banned');
    sayTo(c, { t: 'admin-ok', a: 'unban', target: targetName, note: had ? 'Ban lifted.' : 'That name was not banned.' });
    return;
  }
  const target = findPlayer(room, targetName);
  if (!target) {
    alog(act, targetName, 'no such player');
    sayTo(c, { t: 'admin-fail', a: act, target: targetName, why: 'No player called ' + targetName + ' is in the world.' });
    return;
  }
  if (act === 'kick' || act === 'ban') {
    if (act === 'ban') bannedNames.add(target.name);
    sayTo(target, act === 'ban' ? { t: 'banned', name: target.name, why: 'The admin banned you for this session.' } : { t: 'kicked' });
    alog(act, target.name, act === 'ban' ? 'banned and removed' : 'removed');
    sayTo(c, { t: 'admin-ok', a: act, target: target.name });
    setTimeout(() => { try { target.socket.end(); } catch (e) { } }, 80);
    return;
  }
  if (act === 'tp-to-me') {
    if (me.x == null) { sayTo(c, { t: 'admin-fail', a: act, target: target.name, why: 'Your own position is not known yet. Walk one step.' }); alog(act, target.name, 'admin position unknown'); return; }
    sayTo(target, { t: 'tp', x: me.x, y: me.y, zone: me.zone || '' });
    alog(act, target.name, 'to ' + me.x + ',' + me.y);
    sayTo(c, { t: 'admin-ok', a: act, target: target.name, note: 'Moved to you.' });
    return;
  }
  if (act === 'tp-me-to') {
    if (target.x == null) { sayTo(c, { t: 'admin-fail', a: act, target: target.name, why: 'That player has not moved yet.' }); alog(act, target.name, 'target position unknown'); return; }
    sayTo(c, { t: 'tp', x: target.x, y: target.y, zone: target.zone || '' });
    alog(act, target.name, 'admin moved to ' + target.x + ',' + target.y);
    sayTo(c, { t: 'admin-ok', a: act, target: target.name, note: 'You are beside them.' });
    return;
  }
  if (act === 'freeze' || act === 'unfreeze') {
    target.frozen = act === 'freeze';
    sayTo(target, { t: 'frozen', on: target.frozen });
    alog(act, target.name, target.frozen ? 'frozen' : 'free');
    sayTo(c, { t: 'admin-ok', a: act, target: target.name });
    return;
  }
  if (act === 'mute' || act === 'unmute') {
    target.muted = act === 'mute';
    sayTo(target, { t: 'muted', on: target.muted });
    alog(act, target.name, target.muted ? 'muted' : 'unmuted');
    sayTo(c, { t: 'admin-ok', a: act, target: target.name });
    return;
  }
  alog(act, targetName, 'unknown action');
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
    toRoom(c.room, { t: 'left', id: c.id, name: c.name });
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
  const c = { socket, dead: false, buf: Buffer.alloc(0), id: null, name: '', room: null };
  conns.add(c);
  socket.on('data', (chunk) => {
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
      if (op === 0x8) { drop(c); try { socket.end(); } catch (e) { } return; }
      if (op === 0x9) { try { socket.write(pong(payload)); } catch (e) { } continue; }
      if (op === 0x1 || op === 0x0) onMessage(c, payload.toString('utf8'));
    }
  });
  socket.on('close', () => drop(c));
  socket.on('error', () => drop(c));
});

server.listen(PORT, () => { console.log('Awakening shared world on port ' + PORT); });
