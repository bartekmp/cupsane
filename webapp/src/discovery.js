import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import dnsPacket from 'dns-packet';

const SERVICE = '_ipp._tcp.local';
const SERVICE_SUFFIX = `.${SERVICE}`;
const MAX_INSTANCES = 50;

const MDNS_TARGET = { address: '224.0.0.251', port: 5353 };

// Minimal mDNS client: query(), on('response' | 'error'), destroy().
// Binds an ephemeral port instead of 5353 (which the host may already hold);
// responders answer a non-5353 source by unicast (RFC 6762 section 6.7).
export function createUdpMdns({ target = MDNS_TARGET } = {}) {
  const emitter = new EventEmitter();
  const socket = dgram.createSocket('udp4');
  let closed = false;

  socket.on('error', (err) => emitter.emit('error', err));
  socket.on('message', (message) => {
    let packet;
    try {
      packet = dnsPacket.decode(message);
    } catch {
      return;
    }
    emitter.emit('response', {
      answers: packet.answers ?? [],
      additionals: packet.additionals ?? [],
    });
  });
  socket.bind(0, () => {
    try {
      socket.setMulticastTTL(255);
    } catch (err) {
      emitter.emit('error', err);
    }
  });

  emitter.query = ({ questions }) => {
    const message = dnsPacket.encode({ type: 'query', questions });
    socket.send(message, target.port, target.address, (err) => {
      if (err) {
        emitter.emit('error', err);
      }
    });
  };
  emitter.destroy = () => {
    if (closed) {
      return;
    }
    closed = true;
    socket.close();
  };
  return emitter;
}

function defaultCreateMdns() {
  return createUdpMdns();
}

// TXT data is a list of "key=value" Buffers/strings.
function txtValue(data, key) {
  const items = Array.isArray(data) ? data : [data];
  for (const item of items) {
    const [k, ...rest] = String(item).split('=');
    if (k.toLowerCase() === key) {
      return rest.join('=');
    }
  }
  return '';
}

function buildPrinters(found) {
  const all = [];
  for (const instance of found.instances) {
    const srv = found.srv.get(instance.toLowerCase());
    const address = srv && found.addresses.get(srv.target.toLowerCase());
    if (!address) {
      continue;
    }
    const name = instance.toLowerCase().endsWith(SERVICE_SUFFIX)
      ? instance.slice(0, -SERVICE_SUFFIX.length)
      : instance;
    const model = found.txt.get(instance.toLowerCase()) ?? '';
    all.push({
      name, address, port: srv.port, model,
    });
  }
  all.sort((x, y) => x.name.localeCompare(y.name));

  // Same address:port announced under two names: keep the first by name.
  const unique = new Map();
  for (const printer of all) {
    const key = `${printer.address}:${printer.port}`;
    if (!unique.has(key)) {
      unique.set(key, printer);
    }
  }
  return [...unique.values()];
}

// Browses _ipp._tcp for timeoutMs and resolves the printers found, sorted by name.
export async function discoverPrinters({ timeoutMs = 3000, createMdns = defaultCreateMdns } = {}) {
  let socket;
  try {
    socket = createMdns();
  } catch (err) {
    throw new Error(`mDNS unavailable: ${err.message}`);
  }

  return new Promise((resolve, reject) => {
    const found = {
      instances: new Set(), srv: new Map(), txt: new Map(), addresses: new Map(),
    };
    const asked = new Set();
    let finished = false;

    function finish(err) {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
      if (err) {
        reject(new Error(`mDNS failed: ${err.message}`));
      } else {
        resolve(buildPrinters(found));
      }
    }

    function ask(name, type) {
      const key = `${type} ${name.toLowerCase()}`;
      if (asked.has(key)) {
        return;
      }
      asked.add(key);
      socket.query({ questions: [{ name, type }] });
    }

    function record(answer) {
      const key = answer.name.toLowerCase();
      if (answer.type === 'PTR' && answer.name.toLowerCase() === SERVICE) {
        if (found.instances.size < MAX_INSTANCES) {
          found.instances.add(answer.data);
        }
      } else if (answer.type === 'SRV') {
        found.srv.set(key, answer.data);
      } else if (answer.type === 'TXT') {
        found.txt.set(key, txtValue(answer.data, 'ty'));
      } else if (answer.type === 'A') {
        found.addresses.set(key, answer.data);
      }
    }

    // Responders often omit SRV/TXT/A from the PTR reply, so ask for what is missing.
    function askForMissing() {
      for (const instance of found.instances) {
        const key = instance.toLowerCase();
        if (!found.srv.has(key)) {
          ask(instance, 'SRV');
        }
        if (!found.txt.has(key)) {
          ask(instance, 'TXT');
        }
        const srv = found.srv.get(key);
        if (srv && !found.addresses.has(srv.target.toLowerCase())) {
          ask(srv.target, 'A');
        }
      }
    }

    const timer = setTimeout(() => finish(), timeoutMs);
    socket.on('error', finish);
    socket.on('response', (response) => {
      if (finished) {
        return;
      }
      try {
        for (const answer of [...response.answers, ...(response.additionals ?? [])]) {
          record(answer);
        }
        askForMissing();
      } catch (err) {
        finish(err);
      }
    });

    try {
      socket.query({ questions: [{ name: SERVICE, type: 'PTR' }] });
    } catch (err) {
      finish(err);
    }
  });
}
