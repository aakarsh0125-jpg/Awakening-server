/* Awakening shared world server.
   One file, no packages. Node 18 or newer:  node awakening-server.js
   It speaks plain WebSocket to the game, keeps one world per room name, and
   splits a beast's gold between everyone who hurt it.
   Set PORT if the host asks for one; free hosts like Render set it for you. */
'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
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

function onMessage(c, text) {
  let m;
  try { m = JSON.parse(text); } catch (e) { return; }
  if (!m || typeof m.t !== 'string') return;
  if (process.env.MP_LOG) console.log('msg', m.t, 'from', c.name || '-');
  if (m.t === 'auth' || m.t === 'sync' || m.t === 'pull') { handleDb(c, m); return; }
  if (m.t === 'hello') {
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
    toRoom(room, { t: 'joined', id: c.id, name: c.name }, c.id);
    others.forEach((p) => { if (p.x != null) sayTo(c, { t: 'pos', id: p.id, name: p.name, x: p.x, y: p.y, level: p.level, zone: p.zone }); });
    return;
  }
  if (!c.room) return;
  const room = c.room;
  const me = room.players.get(c.id);
  if (!me) return;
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
    me.x = Math.round(Number(m.x) || 0); me.y = Math.round(Number(m.y) || 0);
    me.level = Math.round(Number(m.level) || 1); me.zone = String(m.zone || '').slice(0, 80);
    toRoom(room, { t: 'pos', id: c.id, name: c.name, x: me.x, y: me.y, level: me.level, zone: me.zone, pvp: !!me.pvp }, c.id);
    return;
  }
  if (m.t === 'chat') {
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
  if (m.t === 'hit') { handleHit(room, { id: c.id, name: c.name }, m); return; }
  if (m.t === 'bye') { try { c.socket.end(); } catch (e) { } return; }
}

function drop(c) {
  if (c.dead) return;
  c.dead = true;
  conns.delete(c);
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
