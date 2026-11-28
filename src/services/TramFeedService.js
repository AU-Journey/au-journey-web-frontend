// TramFeedService.js
// Shared page-owned GPS feed session.
//
// One Socket.IO connection per page serves both trams. On every connect and
// reconnect the session emits a single both-tram snapshot request, then keeps
// every tram updated from push broadcasts. Valid samples are cached per tram
// and replayed to late subscribers, and connection state is observable
// separately from tram data. Synthetic fallback data never enters this live
// state; compatibility fallbacks live in WebSocketGPSService.

import { io } from 'socket.io-client';

const DEFAULT_TRAM_STATUS = 'active';

class TramFeedService {
  constructor(config = {}) {
    this.config = {
      reconnection: true,
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
      timeout: 5000,
      // Injectable transport factory so focused tests can pass a fake socket.
      ...config,
      ioFactory: config.ioFactory || io,
      serverUrl: config.serverUrl || this.getDefaultServerUrl()
    };

    this.socket = null;
    this.isConnected = false;
    this.connectionAttempts = 0;
    this.maxConnectionAttempts = 5;

    // Per-tram live state. A tram keeps null current data until a valid live
    // sample arrives, so missing or malformed payloads never manufacture one.
    this.trams = new Map();

    // Connection observers are separate from per-tram subscribers.
    this.connectionCallbacks = [];
    this.errorCallbacks = [];

    // Enforces one snapshot request per connection epoch.
    this.connectionEpoch = 0;
    this.lastRequestEpoch = -1;

    this.connect();
  }

  // Same URL resolution the previous per-tram service used, so dev and
  // production connect identically through the shared session.
  getDefaultServerUrl() {
    if (typeof window === 'undefined') return 'http://localhost:8080';

    const backendUrl = import.meta.env.VITE_BACKEND_URL;
    if (backendUrl) return backendUrl;

    const hostname = window.location.hostname;
    if (import.meta.env.DEV && (hostname === 'localhost' || hostname === '127.0.0.1')) {
      return `${window.location.protocol}//${hostname}:8080`;
    }

    return window.location.origin;
  }

  // Socket.IO path mirrors the previous service in the browser. Outside a
  // browser (focused tests) a plain default keeps the module runnable.
  getSocketPath() {
    if (typeof window === 'undefined') return '/socket.io/';
    return `${import.meta.env.BASE_URL}socket.io/`;
  }

  connect() {
    clearTimeout(this.reconnectTimer);
    if (this.socket) {
      this.socket.disconnect();
    }

    this.socket = this.config.ioFactory(this.config.serverUrl, {
      path: this.getSocketPath(),
      transports: ['websocket', 'polling'],
      upgrade: true,
      rememberUpgrade: true,
      autoConnect: true,
      reconnection: this.config.reconnection,
      reconnectionAttempts: this.config.reconnectionAttempts,
      reconnectionDelay: this.config.reconnectionDelay,
      timeout: this.config.timeout
    });

    this.setupEventHandlers();
  }

  setupEventHandlers() {
    // Connection events
    this.socket.on('connect', () => {
      this.isConnected = true;
      this.connectionAttempts = 0;
      this.connectionEpoch++;

      // Single both-tram snapshot request on every connect and reconnect.
      this.requestAllTrams();
      this.notifyConnectionChange(true);
    });

    this.socket.on('disconnect', (reason) => {
      this.isConnected = false;
      this.notifyConnectionChange(false);

      if (reason === 'io server disconnect') {
        // Server initiated disconnect - try to reconnect
        this.scheduleReconnect();
      }
    });

    this.socket.on('connect_error', () => {
      this.connectionAttempts++;

      if (this.connectionAttempts >= this.maxConnectionAttempts) {
        this.notifyError('Connection failed, live tram data unavailable');
      }
    });

    this.socket.on('welcome', (data) => {
      console.log('Server welcome:', data.message);
    });

    // Both-tram snapshot response, keyed by tram ID (tram_1 / tram_2).
    this.socket.on('all-trams-data', (allTrams) => {
      this.processAllTramsData(allTrams);
    });

    // Per-tram push updates.
    this.socket.on('tram-data-update', (broadcast) => {
      this.processTramUpdate(broadcast);
    });

    this.socket.on('gps-error', (error) => {
      this.notifyError(error.message || 'GPS data error');
    });

    this.socket.on('tram-error', (error) => {
      this.notifyError(error.message || 'Tram data error');
    });

    this.socket.on('trams-error', (error) => {
      this.notifyError(error?.message || 'Unable to retrieve tram positions');
    });

    this.socket.on('pong', (data) => {
      console.log('Pong received, latency:', Date.now() - data.timestamp, 'ms');
    });
  }

  processAllTramsData(allTrams) {
    if (!allTrams || typeof allTrams !== 'object') {
      console.warn('Ignoring malformed all-trams-data payload:', allTrams);
      return;
    }

    // Trams absent from the snapshot are simply left untouched.
    Object.keys(allTrams).forEach((tramId) => {
      this.processTramUpdate({ tramId, data: allTrams[tramId] }, true);
    });
  }

  processTramUpdate(broadcast, isSnapshot = false) {
    if (!broadcast || typeof broadcast.tramId !== 'string' || broadcast.tramId === '') {
      console.warn('Ignoring tram update without a usable tram ID:', broadcast);
      return;
    }

    const tramId = broadcast.tramId;
    const raw = broadcast.data;
    const state = this.getTramState(tramId, true);

    // An undated snapshot cannot establish that it supersedes a cached sample.
    if (isSnapshot && state.current && !Number.isFinite(this.parseTimestamp(raw?.c?.t))) return;

    const current = this.normalizePoint(raw && raw.c, 0);
    if (!current) {
      // Invalid or missing coordinates never manufacture a live sample.
      console.warn(`Ignoring invalid GPS data for ${tramId}:`, raw);
      return;
    }

    // A delayed snapshot must not replace a newer broadcast.
    if (state.current && !this.isNewerSample(current, state.current)) {
      return;
    }

    const explicitPrevious = this.normalizePoint(raw && raw.p, -5000);
    state.previous = explicitPrevious || (state.current ? { ...state.current } : null);
    state.current = current;
    state.status = (typeof raw.s === 'string' && raw.s !== '') ? raw.s : DEFAULT_TRAM_STATUS;

    this.notifyTram(tramId, this.buildSample(state, 'live'));
  }

  // Converts a raw c/p point into { lat, lon, timestamp } with numeric
  // coordinates. Returns null when the point is unusable. A missing or
  // unparseable reported time falls back to reception time so downstream
  // staleness checks keep working; reported times are preserved verbatim
  // whenever they exist.
  normalizePoint(point, fallbackOffsetMs = 0) {
    if (!point || typeof point !== 'object') return null;

    const lat = this.parseCoordinate(point.lat);
    const lon = this.parseCoordinate(point.lon);

    if (!this.isValidCoordinate(lat, lon)) return null;

    return {
      lat,
      lon,
      timestamp: this.normalizeTimestamp(point.t, fallbackOffsetMs)
    };
  }

  parseCoordinate(value) {
    if (typeof value === 'number') return value;
    return typeof value === 'string' && value.trim() ? Number(value) : NaN;
  }

  isValidCoordinate(lat, lon) {
    return lat !== null && lon !== null &&
      Number.isFinite(lat) && Number.isFinite(lon) &&
      lat >= -90 && lat <= 90 &&
      lon >= -180 && lon <= 180;
  }

  parseTimestamp(reported) {
    if (typeof reported === 'number') return new Date(reported).getTime();
    return typeof reported === 'string' ? Date.parse(reported) : NaN;
  }

  normalizeTimestamp(reported, fallbackOffsetMs = 0) {
    const parsed = this.parseTimestamp(reported);
    const base = Number.isFinite(parsed) ? parsed : Date.now() + fallbackOffsetMs;
    return new Date(base).toISOString();
  }

  isNewerSample(candidate, stored) {
    const candidateTime = Date.parse(candidate.timestamp);
    const storedTime = Date.parse(stored.timestamp);

    if (Number.isFinite(candidateTime) && Number.isFinite(storedTime)) {
      return candidateTime > storedTime;
    }

    // Without comparable reported times, prefer the freshest arrival.
    return true;
  }

  getTramState(tramId, create = false) {
    let state = this.trams.get(tramId);

    if (!state && create) {
      state = { current: null, previous: null, status: null, subscribers: [] };
      this.trams.set(tramId, state);
    }

    return state;
  }

  // Public per-tram subscription. Replays the latest valid normalized sample
  // to late subscribers and returns an unsubscribe callback.
  subscribeTram(tramId, callback) {
    if (typeof tramId !== 'string' || tramId === '' || typeof callback !== 'function') {
      return () => {};
    }

    const state = this.getTramState(tramId, true);
    state.subscribers.push(callback);

    if (state.current) {
      this.notifyTram(tramId, this.buildSample(state, 'replay'), [callback]);
    }

    return () => {
      const index = state.subscribers.indexOf(callback);
      if (index > -1) state.subscribers.splice(index, 1);
    };
  }

  buildSample(state, source) {
    return {
      current: { ...state.current },
      previous: state.previous ? { ...state.previous } : null,
      status: state.status,
      source,
      timestamp: Date.now()
    };
  }

  notifyTram(tramId, sample, callbacks) {
    const listeners = callbacks || (this.getTramState(tramId) ? this.getTramState(tramId).subscribers : []);
    listeners.slice().forEach((callback) => {
      try {
        callback(sample);
      } catch (error) {
        console.error(`Error in ${tramId} update callback:`, error);
      }
    });
  }

  // Reconnecting subscribers can request data during the same connect event.
  requestAllTrams() {
    if (this.lastRequestEpoch === this.connectionEpoch) return;

    if (this.isConnected && this.socket) {
      this.lastRequestEpoch = this.connectionEpoch;
      this.socket.emit('request-all-trams');
    } else {
      console.warn('Cannot request tram data - not connected');
    }
  }

  // Connection state is observable separately from tram data.
  onConnectionChange(callback) {
    this.connectionCallbacks.push(callback);
    return () => {
      const index = this.connectionCallbacks.indexOf(callback);
      if (index > -1) this.connectionCallbacks.splice(index, 1);
    };
  }

  onError(callback) {
    this.errorCallbacks.push(callback);
    return () => {
      const index = this.errorCallbacks.indexOf(callback);
      if (index > -1) this.errorCallbacks.splice(index, 1);
    };
  }

  notifyConnectionChange(connected) {
    this.connectionCallbacks.slice().forEach((callback) => {
      try {
        callback(connected);
      } catch (error) {
        console.error('Error in connection change callback:', error);
      }
    });
  }

  notifyError(error) {
    this.errorCallbacks.slice().forEach((callback) => {
      try {
        callback(error);
      } catch (callbackError) {
        console.error('Error in error callback:', callbackError);
      }
    });
  }

  ping() {
    if (this.isConnected && this.socket) {
      this.socket.emit('ping');
    }
  }

  getConnectionStatus() {
    return {
      isConnected: this.isConnected,
      connectionAttempts: this.connectionAttempts,
      maxConnectionAttempts: this.maxConnectionAttempts,
      environment: 'browser',
      connectionType: this.isConnected ? 'websocket' : 'disconnected',
      serverUrl: this.config.serverUrl,
      socketId: this.socket ? this.socket.id : null,
      tramIds: Array.from(this.trams.keys())
    };
  }

  isConnectionHealthy() {
    return this.isConnected && this.socket && this.socket.connected;
  }

  getConnectionState() {
    if (!this.socket) return 'not_initialized';
    if (this.socket.connected) return 'connected';
    if (this.socket.connecting) return 'connecting';
    if (this.socket.disconnected) return 'disconnected';
    return 'unknown';
  }

  forceReconnect() {
    this.disconnect();
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), 1000);
  }

  // Only the page owner should close the shared connection. Detaching a
  // single tram happens through its unsubscribe callback instead.
  disconnect() {
    clearTimeout(this.reconnectTimer);
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
    if (this.isConnected) {
      this.isConnected = false;
      this.notifyConnectionChange(false);
    }
  }
}

let sharedFeedInstance = null;

// Page-owned singleton. The first call creates and connects the session, so
// bootstrapping it early in main.js connects the feed before the tram models
// finish loading. Later calls return the same live session.
export function getTramFeed(config = {}) {
  if (!sharedFeedInstance) {
    sharedFeedInstance = new TramFeedService(config);
  }
  return sharedFeedInstance;
}

export default TramFeedService;
