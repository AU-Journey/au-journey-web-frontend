// SceneLifecycle.js
// Pane-scoped readiness, failure, and presentation-budget state for the 3D
// view. Pure logic with no DOM and no rendering imports so focused checks can
// run on plain Node. SchoolMap owns one instance; the future view coordinator
// observes it through the SchoolMap callbacks and status API.

const REQUIRED_ASSETS = ['school_main', 'school_secondary', 'tram_1', 'tram_2'];
const PRIMARY_PIXEL_RATIO_CAP = 2;
const PREVIEW_PIXEL_RATIO_CAP = 1;
// Tuning baseline for the live preview tile; adjust from low-end mobile checks.
const DEFAULT_PREVIEW_FRAME_INTERVAL_MS = 1000 / 12;

class SceneLifecycle {
  /**
   * @param {Object} [handlers]
   * @param {(detail:{attachedAssets:string[], paneSize:{width:number,height:number}})=>void} [handlers.onReady]
   * @param {(detail:{stage:string, error:unknown})=>void} [handlers.onFailure]
   */
  constructor(handlers = {}) {
    this.onReady = typeof handlers.onReady === 'function' ? handlers.onReady : null;
    this.onFailure = typeof handlers.onFailure === 'function' ? handlers.onFailure : null;

    this.requiredAssets = new Set(REQUIRED_ASSETS);
    this.attachedAssets = new Set();

    this.previewFrameIntervalMs = DEFAULT_PREVIEW_FRAME_INTERVAL_MS;

    // starting | ready | failed | disposed
    this.state = 'starting';
    this.presentation = 'primary';
    this.failure = null;
    this.paneSize = { width: 0, height: 0 };

    this.hasDrawn = false;
    this.lastDrawAt = 0;
  }

  /**
   * Record a required asset being attached to the scene. Ignored after the
   * view settled, so a late load callback cannot resurrect a disposed scene.
   */
  markAssetAttached(id) {
    if (this.state !== 'starting' || !this.requiredAssets.has(id)) return;
    this.attachedAssets.add(id);
  }

  /**
   * Record a rendered frame. A frame only counts toward readiness when the
   * pane had a nonzero size, so a hidden or zero-sized tile never readies.
   */
  markFirstFrameRendered(width, height) {
    if (this.state !== 'starting') return;
    if (!(width > 0) || !(height > 0)) return;
    if (this.attachedAssets.size < this.requiredAssets.size) return;
    this.state = 'ready';
    if (this.onReady) {
      this.onReady({
        attachedAssets: [...this.attachedAssets],
        paneSize: { ...this.paneSize }
      });
    }
  }

  setPaneSize(width, height) {
    this.paneSize = { width, height };
  }

  /**
   * Fail the view. Returns true the first time the failure is observed,
   * so callers can run one-time teardown behind it.
   */
  fail(stage, error) {
    if (this.state === 'failed' || this.state === 'disposed') return false;
    this.state = 'failed';
    this.failure = { stage, error };
    if (this.onFailure) this.onFailure({ stage, error });
    return true;
  }

  // Disposal preserves a recorded failure so the coordinator can still read
  // why a torn-down view died.
  markDisposed() {
    if (this.state === 'failed') return;
    this.state = 'disposed';
  }

  get ready() {
    return this.state === 'ready';
  }

  get failed() {
    return this.state === 'failed';
  }

  get disposed() {
    return this.state === 'disposed';
  }

  /**
   * Switch presentation role. Returns false for unknown modes, no-op
   * requests, and settled views, so callers skip redundant reapplication.
   */
  setPresentation(mode) {
    if (mode !== 'primary' && mode !== 'preview') return false;
    if (this.state === 'disposed' || this.state === 'failed') return false;
    if (this.presentation === mode) return false;
    this.presentation = mode;
    return true;
  }

  /**
   * Frame admission for the render loop. Primary always draws; preview
   * admits at most one draw per previewFrameIntervalMs of wall time.
   */
  shouldDrawNow(now) {
    if (this.presentation !== 'preview') return true;
    if (!this.hasDrawn) return true;
    return now - this.lastDrawAt >= this.previewFrameIntervalMs;
  }

  markDrawn(now) {
    this.hasDrawn = true;
    this.lastDrawAt = now;
  }

  /** Drawing pixel ratio for a presentation mode under the device ratio. */
  pixelRatioFor(mode, devicePixelRatio) {
    const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1;
    const cap = mode === 'preview' ? PREVIEW_PIXEL_RATIO_CAP : PRIMARY_PIXEL_RATIO_CAP;
    return Math.min(dpr, cap);
  }

  getStatus() {
    return {
      state: this.state,
      presentation: this.presentation,
      paneSize: { ...this.paneSize },
      attachedAssets: [...this.attachedAssets],
      missingAssets: [...this.requiredAssets].filter((id) => !this.attachedAssets.has(id)),
      failure: this.failure ? { stage: this.failure.stage } : null
    };
  }
}

export default SceneLifecycle;
