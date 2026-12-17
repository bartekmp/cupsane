import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import dgram from 'node:dgram';
import dnsPacket from 'dns-packet';
import { discoverPrinters, createUdpMdns } from '../src/discovery.js';

const SVC = '_ipp._tcp.local';

// Fake mdns socket; `reply(socket, questions)` may emit responses after each query.
function fakeMdns(reply = () => {}) {
  const socket = new EventEmitter();
  socket.queries = [];
  socket.destroyed = false;
  socket.query = (q) => {
    socket.queries.push(q);
    setImmediate(() => reply(socket, q.questions));
  };
  socket.destroy = () => { socket.destroyed = true; };
  socket.respond = (answers, additionals = []) => socket.emit('response', { answers, additionals });
  return socket;
}

const ptr = (instance) => ({ name: SVC, type: 'PTR', data: `${instance}.${SVC}` });
const srv = (instance, target, port = 631) => ({
  name: `${instance}.${SVC}`, type: 'SRV', data: { port, target },
});
const txt = (instance, ty) => ({
  name: `${instance}.${SVC}`, type: 'TXT', data: [Buffer.from('rp=ipp/print'), Buffer.from(`ty=${ty}`)],
});
const a = (name, data) => ({ name, type: 'A', data });

const run = (socket) => discoverPrinters({ timeoutMs: 50, createMdns: () => socket });

test('assembles PTR, SRV, TXT and A into one printer', async () => {
  const socket = fakeMdns((s) => s.respond(
    [ptr('Laser X')],
    [srv('Laser X', 'laser.local'), txt('Laser X', 'HP Laser X'), a('laser.local', '10.0.0.5')],
  ));
  const printers = await run(socket);
  assert.deepEqual(printers, [{
    name: 'Laser X', address: '10.0.0.5', port: 631, model: 'HP Laser X',
  }]);
  assert.equal(socket.destroyed, true);
  assert.deepEqual(socket.queries[0], { questions: [{ name: SVC, type: 'PTR' }] });
});

test('sends follow-up queries when the PTR response has no additionals', async () => {
  const socket = fakeMdns((s, questions) => {
    const [{ name, type }] = questions;
    if (type === 'PTR') s.respond([ptr('Laser X')]);
    if (type === 'SRV') s.respond([srv('Laser X', 'laser.local', 8631)]);
    if (type === 'TXT') s.respond([txt('Laser X', 'Model')]);
    if (type === 'A' && name === 'laser.local') s.respond([a('laser.local', '10.0.0.5')]);
  });
  const printers = await run(socket);
  assert.deepEqual(printers, [{
    name: 'Laser X', address: '10.0.0.5', port: 8631, model: 'Model',
  }]);
});

test('dedupes by address:port and sorts by name', async () => {
  const socket = fakeMdns((s) => s.respond(
    [ptr('Zeta'), ptr('Alpha'), ptr('Alpha copy')],
    [
      srv('Zeta', 'z.local'), srv('Alpha', 'a.local'), srv('Alpha copy', 'a.local'),
      a('z.local', '10.0.0.9'), a('a.local', '10.0.0.1'),
    ],
  ));
  const printers = await run(socket);
  assert.equal(printers.length, 2);
  assert.deepEqual(printers.map((p) => p.name), ['Alpha', 'Zeta']);
  assert.deepEqual(printers.map((p) => p.address), ['10.0.0.1', '10.0.0.9']);
  assert.equal(printers[0].model, '');
});

test('skips printers without an IPv4 address', async () => {
  const socket = fakeMdns((s) => s.respond(
    [ptr('V6 only')],
    [srv('V6 only', 'v6.local'), { name: 'v6.local', type: 'AAAA', data: 'fe80::1' }],
  ));
  assert.deepEqual(await run(socket), []);
});

test('resolves at the timeout with what was collected', async () => {
  const socket = fakeMdns((s) => s.respond(
    [ptr('Late')],
    [srv('Late', 'late.local'), a('late.local', '10.0.0.7')],
  ));
  const started = Date.now();
  const printers = await run(socket);
  assert.equal(printers.length, 1);
  assert.ok(Date.now() - started >= 40);
});

test('resolves empty when nothing answers', async () => {
  const socket = fakeMdns();
  assert.deepEqual(await run(socket), []);
  assert.equal(socket.destroyed, true);
});

test('rejects on a socket error and destroys the socket', async () => {
  const socket = fakeMdns((s) => s.emit('error', new Error('bind failed')));
  await assert.rejects(run(socket), /bind failed/);
  assert.equal(socket.destroyed, true);
});

test('rejects when the socket cannot be created', async () => {
  await assert.rejects(
    discoverPrinters({ timeoutMs: 50, createMdns: () => { throw new Error('no interface'); } }),
    /no interface/,
  );
});

test('late response and error after settling are ignored', async () => {
  const socket = fakeMdns();
  const printers = await run(socket);
  assert.deepEqual(printers, []);
  assert.doesNotThrow(() => {
    socket.respond([ptr('Late')], [srv('Late', 'late.local'), a('late.local', '10.0.0.7')]);
    socket.emit('error', new Error('late'));
  });
  assert.equal(socket.queries.length, 1);
});

test('a query that throws rejects once and destroys the socket', async () => {
  const socket = fakeMdns();
  socket.query = () => { throw new Error('send failed'); };
  await assert.rejects(run(socket), /send failed/);
  assert.equal(socket.destroyed, true);
});

test('a responder that keeps emitting still resolves at the timeout', async () => {
  const socket = fakeMdns();
  const ticker = setInterval(() => socket.respond([ptr('Chatty')]), 5);
  const started = Date.now();
  try {
    await run(socket);
  } finally {
    clearInterval(ticker);
  }
  assert.ok(Date.now() - started < 500);
});

// A local UDP socket stands in for the multicast group and answers every query.
async function startResponder() {
  const server = dgram.createSocket('udp4');
  server.on('message', (message, rinfo) => {
    const query = dnsPacket.decode(message);
    const reply = dnsPacket.encode({
      type: 'response',
      questions: query.questions,
      answers: [{ name: SVC, type: 'PTR', ttl: 120, data: `Loop._ipp._tcp.local` }],
      additionals: [
        { name: 'Loop._ipp._tcp.local', type: 'SRV', data: { port: 631, target: 'loop.local' } },
        { name: 'Loop._ipp._tcp.local', type: 'TXT', data: ['ty=Loop Model'] },
        { name: 'loop.local', type: 'A', data: '10.0.0.8' },
      ],
    });
    server.send(reply, rinfo.port, rinfo.address);
  });
  await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve));
  return server;
}

test('udp adapter decodes a unicast reply and never binds 5353', async () => {
  const responder = await startResponder();
  const target = { address: '127.0.0.1', port: responder.address().port };
  let socket;
  try {
    const printers = await discoverPrinters({
      timeoutMs: 300,
      createMdns: () => {
        socket = createUdpMdns({ target });
        return socket;
      },
    });
    assert.deepEqual(printers, [{
      name: 'Loop', address: '10.0.0.8', port: 631, model: 'Loop Model',
    }]);
  } finally {
    responder.close();
  }
});

test('udp adapter ignores garbage and destroy is idempotent', async () => {
  const responder = dgram.createSocket('udp4');
  responder.on('message', (message, rinfo) => responder.send(Buffer.from('nope'), rinfo.port, rinfo.address));
  await new Promise((resolve) => responder.bind(0, '127.0.0.1', resolve));
  const socket = createUdpMdns({ target: { address: '127.0.0.1', port: responder.address().port } });
  let responses = 0;
  socket.on('response', () => { responses += 1; });
  socket.query({ questions: [{ name: SVC, type: 'PTR' }] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(responses, 0);
  socket.destroy();
  assert.doesNotThrow(() => socket.destroy());
  responder.close();
});
