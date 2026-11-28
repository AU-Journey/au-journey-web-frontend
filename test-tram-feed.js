// Focused checks for the shared page-owned GPS feed (increment 01).
// Runs on plain Node with a fake Socket.IO transport, no server required:
//   node test-tram-feed.js

import assert from 'node:assert/strict';
import TramFeedService, { getTramFeed } from './src/services/TramFeedService.js';
import WebSocketGPSService from './src/services/WebSocketGPSService.js';

let passed = 0;
let failed = 0;

function report(name, error) {
  if (error) {
    failed++;
    console.error(`FAIL ${name}: ${error.message}`);
  } else {
    passed++;
    console.log(`PASS ${name}`);
  }
}

async function check(name, run) {
  try {
    await run();
    report(name, null);
  } catch (error) {
    report(name, error);
  }
}

class FakeSocket {
  constructor() {
    this.handlers = new Map();
    this.emitted = [];
    this.id = 'fake-socket';
    this.connected = false;
    this.disconnected = true;
  }

  on(event, handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, []);
    this.handlers.get(event).push(handler);
    return this;
  }

  emit(event, payload) {
    this.emitted.push({ event, payload });
  }

  disconnect() {
    this.connected = false;
    this.disconnected = true;
    this.fire('disconnect', 'io client disconnect');
  }

  fire(event, payload) {
    (this.handlers.get(event) || []).slice().forEach((handler) => handler(payload));
  }

  countEmits(event) {
    return this.emitted.filter((entry) => entry.event === event).length;
  }
}

async function createFeed() {
  const sockets = [];

  const feed = new TramFeedService({
    serverUrl: 'http://feed.test',
    ioFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    }
  });

  return { feed, sockets };
}

function connectSocket(socket) {
  socket.connected = true;
  socket.disconnected = false;
  socket.fire('connect');
}

const rawSample = (lat, t, status = 'active') => ({
  c: { lat: String(lat), lon: '100.836500', t },
  p: { lat: lat - 0.0001, lon: 100.836400, t: '2026-11-28T09:59:50Z' },
  s: status
});

const tests = [];

tests.push(['snapshot serves both trams with one request per connect', async () => {
  const { feed, sockets } = await createFeed();
  connectSocket(sockets[0]);

  assert.equal(sockets[0].countEmits('request-all-trams'), 1, 'one snapshot request on connect');

  const t1 = [];
  const t2 = [];
  feed.subscribeTram('tram_1', (s) => t1.push(s));
  feed.subscribeTram('tram_2', (s) => t2.push(s));

  sockets[0].fire('all-trams-data', {
    tram_1: rawSample(13.6124, '2026-11-28T10:00:00Z'),
    tram_2: rawSample(13.6200, '2026-11-28T10:00:00Z', 'moving')
  });

  assert.equal(t1.length, 1, 'tram_1 subscriber notified');
  assert.equal(t2.length, 1, 'tram_2 subscriber notified');
  assert.equal(typeof t1[0].current.lat, 'number', 'latitude normalized to number');
  assert.equal(typeof t1[0].current.lon, 'number', 'longitude normalized to number');
  assert.equal(t1[0].current.lat, 13.6124, 'string latitude parsed');
  assert.equal(t1[0].current.timestamp, '2026-11-28T10:00:00.000Z', 'reported timestamp preserved');
  assert.ok(Math.abs(t1[0].previous.lat - 13.6123) < 1e-9, 'previous point from payload p');
  assert.equal(t1[0].status, 'active', 'status from payload s');
  assert.equal(t2[0].status, 'moving', 'per-tram status');
}]);

tests.push(['late subscriber receives the latest sample replayed', async () => {
  const { feed, sockets } = await createFeed();
  connectSocket(sockets[0]);

  sockets[0].fire('all-trams-data', { tram_1: rawSample(13.61, '2026-11-28T10:00:00Z') });

  const late = [];
  feed.subscribeTram('tram_1', (s) => late.push(s));

  assert.equal(late.length, 1, 'replay delivered on subscribe');
  assert.equal(late[0].source, 'replay', 'replay source marker');
  assert.equal(late[0].current.lat, 13.61, 'replayed current matches latest');
  assert.equal(late[0].status, 'active', 'replay carries status');
}]);

tests.push(['delayed snapshot cannot replace a newer broadcast', async () => {
  const { feed, sockets } = await createFeed();
  connectSocket(sockets[0]);

  const samples = [];
  feed.subscribeTram('tram_1', (s) => samples.push(s));

  sockets[0].fire('all-trams-data', { tram_1: rawSample(13.61, '2026-11-28T10:00:00Z') });
  sockets[0].fire('tram-data-update', { tramId: 'tram_1', data: rawSample(13.63, '2026-11-28T10:00:10Z') });
  assert.equal(samples.length, 2, 'broadcast accepted');

  sockets[0].fire('all-trams-data', { tram_1: rawSample(13.62, '2026-11-28T10:00:05Z') });
  assert.equal(samples.length, 2, 'older snapshot ignored');
  sockets[0].fire('all-trams-data', { tram_1: { c: { lat: 13.62, lon: 100.8 } } });
  assert.equal(samples.length, 2, 'undated snapshot ignored after broadcast');
  assert.equal(samples[1].current.lat, 13.63, 'newer broadcast kept');

  sockets[0].fire('tram-data-update', { tramId: 'tram_1', data: rawSample(13.63, '2026-11-28T10:00:10Z') });
  assert.equal(samples.length, 2, 'duplicate timestamp ignored');

  sockets[0].fire('tram-data-update', { tramId: 'tram_1', data: { c: { lat: 13.64, lon: 100.8365, t: '2026-11-28T10:00:20Z' } } });
  assert.equal(samples.length, 3, 'newer broadcast accepted');
  assert.equal(samples[2].previous.lat, 13.63, 'previous falls back to prior current without p');
}]);

tests.push(['malformed and missing data never manufacture a live sample', async () => {
  const { feed, sockets } = await createFeed();
  connectSocket(sockets[0]);

  const samples = [];
  feed.subscribeTram('tram_1', (s) => samples.push(s));
  feed.subscribeTram('tram_2', (s) => samples.push(s));

  sockets[0].fire('tram-data-update', { tramId: 'tram_1', data: { c: { lat: 'not-a-number', lon: 100.8, t: '2026-11-28T10:00:00Z' }, p: { lat: 13.6, lon: 100.8, t: '2026-11-28T09:59:50Z' } } });
  sockets[0].fire('tram-data-update', { tramId: 'tram_1', data: { c: { lat: '13.61invalid', lon: 100.8 } } });
  sockets[0].fire('tram-data-update', { tramId: 'tram_1', data: { p: { lat: 13.6, lon: 100.8, t: '2026-11-28T09:59:50Z' } } });
  sockets[0].fire('tram-data-update', { tramId: 'tram_1', data: null });
  sockets[0].fire('tram-data-update', { data: rawSample(13.61, '2026-11-28T10:00:00Z') });
  sockets[0].fire('tram-data-update', null);
  sockets[0].fire('all-trams-data', { tram_1: rawSample(13.99, '2026-11-28T10:00:30Z') }); // tram_2 absent

  assert.equal(samples.length, 1, 'only the one valid tram_1 sample delivered');
  assert.equal(samples[0].current.lat, 13.99, 'valid snapshot sample accepted');

  const late2 = [];
  feed.subscribeTram('tram_2', (s) => late2.push(s));
  assert.equal(late2.length, 0, 'absent tram has no replay');
}]);

tests.push(['missing reported time falls back to reception time', async () => {
  const { feed, sockets } = await createFeed();
  connectSocket(sockets[0]);

  const samples = [];
  feed.subscribeTram('tram_1', (s) => samples.push(s));

  const before = Date.now();
  sockets[0].fire('tram-data-update', { tramId: 'tram_1', data: { c: { lat: 13.6124, lon: 100.8365 } } });

  assert.equal(samples.length, 1, 'valid coordinates accepted without t');
  const received = Date.parse(samples[0].current.timestamp);
  assert.ok(Number.isFinite(received), 'timestamp present');
  assert.ok(received >= before - 5 && received <= Date.now() + 5, 'timestamp is reception time');
}]);

tests.push(['reconnect requests a fresh snapshot and reports connection state', async () => {
  const { feed, sockets } = await createFeed();
  connectSocket(sockets[0]);

  const connectionEvents = [];
  feed.onConnectionChange((connected) => {
    connectionEvents.push(connected);
    if (connected) feed.requestAllTrams();
  });

  sockets[0].fire('disconnect', 'transport close');
  assert.equal(feed.isConnectionHealthy(), false, 'unhealthy while disconnected');

  connectSocket(sockets[0]);
  assert.equal(feed.isConnectionHealthy(), true, 'healthy after reconnect');
  assert.equal(sockets[0].countEmits('request-all-trams'), 2, 'fresh snapshot requested on reconnect');

  feed.requestAllTrams();
  assert.equal(sockets[0].countEmits('request-all-trams'), 2, 'duplicate request within one connection ignored');

  assert.deepEqual(connectionEvents, [false, true], 'connection observers notified separately');
}]);

tests.push(['unsubscribing one tram leaves the other and the connection alive', async () => {
  const { feed, sockets } = await createFeed();
  connectSocket(sockets[0]);

  sockets[0].fire('all-trams-data', {
    tram_1: rawSample(13.61, '2026-11-28T10:00:00Z'),
    tram_2: rawSample(13.62, '2026-11-28T10:00:00Z')
  });

  const t1 = [];
  const t2 = [];
  const unsubscribe1 = feed.subscribeTram('tram_1', (s) => t1.push(s));
  feed.subscribeTram('tram_2', (s) => t2.push(s));

  unsubscribe1();
  unsubscribe1(); // idempotent

  sockets[0].fire('tram-data-update', { tramId: 'tram_1', data: rawSample(13.615, '2026-11-28T10:00:10Z') });
  sockets[0].fire('tram-data-update', { tramId: 'tram_2', data: rawSample(13.625, '2026-11-28T10:00:10Z') });

  assert.equal(t1.length, 1, 'only the pre-unsubscribe replay was delivered');
  assert.equal(t2.length, 2, 'other tram keeps receiving updates');
  assert.equal(t2[1].current.lat, 13.625, 'other tram received the new sample');
  assert.equal(feed.isConnectionHealthy(), true, 'shared connection stays open');
}]);

tests.push(['per-tram facades share the session and dispose independently', async () => {
  const { feed, sockets } = await createFeed();
  connectSocket(sockets[0]);

  const svc1 = new WebSocketGPSService({ tramId: 'tram_1', session: feed });
  const svc2 = new WebSocketGPSService({ tramId: 'tram_2', session: feed });

  const got1 = [];
  const got2 = [];
  svc1.onGPSUpdate((s) => got1.push(s));
  svc2.onGPSUpdate((s) => got2.push(s));

  sockets[0].fire('all-trams-data', {
    tram_1: rawSample(13.61, '2026-11-28T10:00:00Z'),
    tram_2: rawSample(13.62, '2026-11-28T10:00:00Z')
  });

  assert.equal(got1.length, 1, 'facade tram_1 notified');
  assert.equal(got2.length, 1, 'facade tram_2 notified');
  assert.deepEqual(Object.keys(got1[0]).sort(), ['current', 'previous', 'source', 'status', 'timestamp'], 'legacy callback shape');

  // Disposing one tram must never disconnect the other.
  svc1.disconnect();

  sockets[0].fire('tram-data-update', { tramId: 'tram_1', data: rawSample(13.615, '2026-11-28T10:00:10Z') });
  sockets[0].fire('tram-data-update', { tramId: 'tram_2', data: rawSample(13.625, '2026-11-28T10:00:10Z') });

  assert.equal(got1.length, 1, 'detached facade silent');
  assert.equal(got2.length, 2, 'other facade unaffected');
  assert.equal(feed.isConnectionHealthy(), true, 'session survives a facade dispose');

  const status = svc2.getConnectionStatus();
  assert.equal(status.tramId, 'tram_2', 'status carries tram id');
  assert.equal(status.isConnected, true, 'status reports shared connection');
  assert.equal(status.hasCurrentGPS, true, 'status reports live cache');

  svc2.requestTramData();
  assert.equal(sockets[0].countEmits('request-all-trams'), 1, 'already-served epoch not re-requested');
}]);

tests.push(['a facade created after live data replays into position state', async () => {
  const { feed, sockets } = await createFeed();
  connectSocket(sockets[0]);

  sockets[0].fire('all-trams-data', { tram_1: rawSample(13.61, '2026-11-28T10:00:00Z') });

  const svc = new WebSocketGPSService({ tramId: 'tram_1', session: feed });
  const got = [];
  svc.onGPSUpdate((s) => got.push(s));

  assert.equal(got.length, 1, 'movement listener receives the cached replay');
  assert.equal(got[0].current.lat, 13.61);
  const status = svc.getConnectionStatus();
  assert.equal(status.hasCurrentGPS, true, 'replayed sample cached on the facade');
  assert.equal(status.lastUpdateTime, '2026-11-28T10:00:00.000Z', 'cached timestamp is the reported one');

  const points = await svc.getBothGPSPoints();
  assert.equal(points.source, 'websocket', 'live data returned while connected');
  assert.equal(points.current.lat, 13.61, 'live current returned');
}]);

tests.push(['legacy simulation fallback stays outside the live state', async () => {
  const { feed } = await createFeed(); // never connected

  const svc = new WebSocketGPSService({ tramId: 'tram_1', session: feed });
  const points = await svc.getBothGPSPoints();

  assert.equal(points.source, 'simulation', 'disconnected facade returns simulation data');
  assert.equal(points.status, 'simulated', 'simulation status preserved');

  const live = [];
  feed.subscribeTram('tram_1', (s) => live.push(s));
  assert.equal(live.length, 0, 'no live sample was manufactured');
}]);

tests.push(['getTramFeed returns one page-owned session', async () => {
  const sockets = [];
  const first = getTramFeed({
    serverUrl: 'http://shared.test',
    ioFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    }
  });
  const second = getTramFeed();

  assert.equal(first, second, 'same session instance');
  assert.equal(sockets.length, 1, 'one socket for the page');
}]);

for (const [name, run] of tests) {
  await check(name, run);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
