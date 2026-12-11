/* Awakening shared world server.
   One file, no packages. Node 18 or newer:  node awakening-server.js
   It speaks plain WebSocket to the game, keeps one world per room name, and
   splits a beast's gold between everyone who hurt it.
   Set PORT if the host asks for one; free hosts like Render set it for you. */
'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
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
  const id = String(name || 'beast').slice(0, 24);
  if (!rooms.has(id)) rooms.set(id, { id, players: new Map(), beasts: [], dmg: new Map() });
  return rooms.get(id);
}
function sayTo(c, obj) {
  if (c.dead) return;
  try { c.socket.write(frame(Buffer.from(JSON.stringify(obj)))); } catch (e) { c.dead = true; }
}
function toRoom(room, obj, exceptId) {
  room.players.forEach((p, id) => { if (id !== exceptId) sayTo(p, obj); });
}
function playerList(room) {
  const out = [];
  room.players.forEach((p, id) => out.push({ id, name: p.name, x: p.x, y: p.y, level: p.level, zone: p.zone }));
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
  if (m.t === 'hello') {
    const room = roomOf(m.room);
    c.name = String(m.name || 'player').slice(0, 20);
    c.room = room;
    c.id = 'p' + (nextId++);
    room.players.set(c.id, { id: c.id, name: c.name, x: null, y: null, level: 1, zone: '', socket: c.socket });
    const others = playerList(room).filter((p) => p.id !== c.id);
    sayTo(c, { t: 'welcome', id: c.id, room: room.id, players: playerList(room), beasts: room.beasts });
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
    toRoom(room, { t: 'pos', id: c.id, name: c.name, x: me.x, y: me.y, level: me.level, zone: me.zone }, c.id);
    return;
  }
  if (m.t === 'chat') {
    const text = String(m.text || '').slice(0, 200);
    if (!text) return;
    toRoom(room, { t: 'chat', id: c.id, name: c.name, text, x: me.x, y: me.y }, c.id);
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
