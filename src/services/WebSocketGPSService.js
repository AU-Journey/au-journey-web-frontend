// WebSocket-based GPS Service
// Per-tram compatibility facade over the shared page-owned TramFeedService
// session. The Socket.IO connection, both-tram snapshot requests, per-tram
// caching, and replay live in the shared session; this class keeps the API
// the existing 3D movement uses. Synthetic simulation data stays available
// for legacy fallbacks and never enters the shared live state.

import { getTramFeed } from './TramFeedService.js';

class WebSocketGPSService {
  constructor(config = {}) {
    this.config = {
      tramId: config.tramId || 'tram_1', // Default to tram_1
      ...config
    };

    // Shared page-owned session, injectable for focused tests.
    this.session = config.session || getTramFeed({ serverUrl: config.serverUrl });

    this.socket = null; // Kept null; transport lives on the shared session
    this.isConnected = false;
    this.connectionAttempts = 0;
    this.maxConnectionAttempts = 5;

    // Mirrors the latest live sample for this tram once one arrives.
    this.currentGPS = null;
    this.previousGPS = null;
    this.lastStatus = null;
    this.lastLiveSample = null;

    // Event callbacks
    this.onGPSUpdateCallbacks = [];
    this.onConnectionChangeCallbacks = [];
    this.onErrorCallbacks = [];

    // Fallback simulation data (legacy compatibility only)
    this.initializeSimulationData();

    this.attachSession();
  }

  attachSession() {
    // Per-tram subscription through the shared session. Late subscribers
    // immediately receive the latest valid sample, so a tram model that
    // finishes loading after the feed started still positions itself.
    this.unsubscribeTram = this.session.subscribeTram(this.config.tramId, (sample) => {
      this.handleLiveSample(sample);
    });

    this.unsubscribeConnection = this.session.onConnectionChange((connected) => {
      this.isConnected = connected;
      this.notifyConnectionChange(connected);
    });

    this.unsubscribeError = this.session.onError((error) => {
      this.notifyError(error);
    });

    this.isConnected = this.session.isConnectionHealthy();
  }

  handleLiveSample(sample) {
    this.currentGPS = sample.current ? { ...sample.current } : null;
    this.previousGPS = sample.previous ? { ...sample.previous } : null;
    this.lastStatus = sample.status || null;
    this.lastLiveSample = sample;

    this.notifyGPSUpdate({
      current: this.currentGPS,
      previous: this.previousGPS,
      status: sample.status,
      source: sample.source,
      timestamp: sample.timestamp
    });
  }

  // Public API methods (maintain compatibility with existing code)
  async getBothGPSPoints() {
    if (this.session.isConnectionHealthy() && this.lastLiveSample) {
      return {
        current: this.currentGPS,
        previous: this.previousGPS,
        fromCache: false,
        timestamp: Date.now(),
        status: this.lastStatus || 'active',
        source: 'websocket'
      };
    } else {
      // Fallback to simulation
      return this.getSimulationData();
    }
  }

  hasGPSChanged(newGPS, oldGPS) {
    if (!oldGPS || !newGPS) return true;

    const latDiff = Math.abs(newGPS.lat - oldGPS.lat);
    const lonDiff = Math.abs(newGPS.lon - oldGPS.lon);
    const threshold = 0.00001; // Increased threshold to ignore GPS noise/drift

    return latDiff > threshold || lonDiff > threshold;
  }

  isGPSDataStale(timestamp, staleThresholdMs = 60000) {
    if (!timestamp) return true;

    const dataTime = new Date(timestamp).getTime();
    const now = Date.now();

    return (now - dataTime) > staleThresholdMs;
  }

  // Event subscription methods
  onGPSUpdate(callback) {
    this.onGPSUpdateCallbacks.push(callback);
    if (this.lastLiveSample) this.notifyGPSUpdate(this.lastLiveSample, [callback]);
    return () => {
      const index = this.onGPSUpdateCallbacks.indexOf(callback);
      if (index > -1) this.onGPSUpdateCallbacks.splice(index, 1);
    };
  }

  onConnectionChange(callback) {
    this.onConnectionChangeCallbacks.push(callback);
    return () => {
      const index = this.onConnectionChangeCallbacks.indexOf(callback);
      if (index > -1) this.onConnectionChangeCallbacks.splice(index, 1);
    };
  }

  onError(callback) {
    this.onErrorCallbacks.push(callback);
    return () => {
      const index = this.onErrorCallbacks.indexOf(callback);
      if (index > -1) this.onErrorCallbacks.splice(index, 1);
    };
  }

  // Notification methods
  notifyGPSUpdate(data, callbacks = this.onGPSUpdateCallbacks.slice()) {
    callbacks.forEach(callback => {
      try {
        callback(data);
      } catch (error) {
        console.error('Error in GPS update callback:', error);
      }
    });
  }

  notifyConnectionChange(connected) {
    this.onConnectionChangeCallbacks.forEach(callback => {
      try {
        callback(connected);
      } catch (error) {
        console.error('Error in connection change callback:', error);
      }
    });
  }

  notifyError(error) {
    this.onErrorCallbacks.forEach(callback => {
      try {
        callback(error);
      } catch (error) {
        console.error('Error in error callback:', error);
      }
    });
  }

  // Utility methods
  ping() {
    this.session.ping();
  }

  // Snapshot request for this tram's data. The shared session already
  // requests both trams on every connect, so this only forces a request
  // when the current connection has not been served yet.
  requestTramData() {
    this.session.requestAllTrams();
  }

  // Legacy alias - the shared snapshot covers both trams.
  requestGPSData() {
    this.session.requestAllTrams();
  }

  // Detach from the shared session. The page-owned connection stays open
  // for the other tram; only the page owner closes it.
  disconnect() {
    if (this.unsubscribeTram) {
      this.unsubscribeTram();
      this.unsubscribeTram = null;
    }

    if (this.unsubscribeConnection) {
      this.unsubscribeConnection();
      this.unsubscribeConnection = null;
    }

    if (this.unsubscribeError) {
      this.unsubscribeError();
      this.unsubscribeError = null;
    }

    this.isConnected = false;
  }

  // Simulation fallback (legacy compatibility, never enters live state)
  initializeSimulationData() {
    this.currentGPS = {
      lat: 13.612441,
      lon: 100.836478,
      timestamp: new Date().toISOString()
    };

    this.previousGPS = {
      lat: 13.612412,
      lon: 100.836585,
      timestamp: new Date(Date.now() - 5000).toISOString()
    };
  }

  getSimulationData() {
    return {
      current: this.currentGPS,
      previous: this.previousGPS,
      fromCache: false,
      timestamp: Date.now(),
      status: 'simulated',
      source: 'simulation'
    };
  }

  isValidGPSData(data) {
    if (!data) return false;

    const lat = typeof data.lat === 'number' ? data.lat : parseFloat(data.lat);
    const lon = typeof data.lon === 'number' ? data.lon : parseFloat(data.lon);

    return !isNaN(lat) && !isNaN(lon) &&
           lat >= -90 && lat <= 90 &&
           lon >= -180 && lon <= 180;
  }

  // Connection status and management methods
  getConnectionStatus() {
    const sessionStatus = this.session.getConnectionStatus();

    return {
      isConnected: sessionStatus.isConnected,
      hasCurrentGPS: this.currentGPS !== null,
      hasPreviousGPS: this.previousGPS !== null,
      connectionAttempts: sessionStatus.connectionAttempts,
      maxConnectionAttempts: sessionStatus.maxConnectionAttempts,
      lastUpdateTime: this.currentGPS ? this.currentGPS.timestamp : null,
      environment: 'browser',
      connectionType: sessionStatus.isConnected ? 'websocket' : 'simulation',
      serverUrl: sessionStatus.serverUrl,
      socketId: sessionStatus.socketId,
      tramId: this.config.tramId
    };
  }

  // Check if connection is healthy
  isConnectionHealthy() {
    return this.session.isConnectionHealthy();
  }

  // Get connection state for debugging
  getConnectionState() {
    return this.session.getConnectionState();
  }

  // Force reconnection of the shared session
  forceReconnect() {
    this.session.forceReconnect();
  }

}

export default WebSocketGPSService;
