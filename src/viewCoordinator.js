// viewCoordinator.js
// Page-level coordinator for the 2D-first /tram/ shell. Owns boot order, the
// shared GPS wiring into both views, one automatic 3D promotion, manual swaps,
// the pane-slot transition, the accessible swap control, and status text.
// Rendering internals stay inside campusMap.js and SchoolMap.js; decisions
// stay inside viewSwapPolicy.js.

import { createCampusMap } from './campus-map/campusMap.js';
import { createViewSwapPolicy } from './viewSwapPolicy.js';

// Keep in sync with --tram-swap-motion in the index.html shell styles.
const swapMotionMs = 300;
const settleGraceMs = 120;
const readyMessageMs = 2400;
const staleSampleAfterMs = 30000;
const statusTickMs = 5000;
const trackedTramIds = ['tram_1', 'tram_2'];

const swapLabels = {
  map3d: 'Show 3D view',
  map2d: 'Show 2D map',
};

const announcements = {
  ready3d: '3D view ready',
  failed3d: '3D view unavailable',
};

export function createViewCoordinator({ stage, tramFeed, importSchoolMap } = {}) {
  if (!stage || !tramFeed) throw new Error('createViewCoordinator requires a stage element and a tram feed');

  const pane2d = stage.querySelector('[data-pane="map2d"]');
  const pane3d = stage.querySelector('[data-pane="map3d"]');
  const swapControl = stage.querySelector('[data-swap]');
  const swapChip = swapControl.querySelector('[data-swap-chip]');
  const feedStatusOutput = stage.querySelector('[data-feed-status]');
  const viewStatusOutput = stage.querySelector('[data-view-status]');
  const announcerOutput = stage.querySelector('[data-announcer]');

  const loadSchoolMap = importSchoolMap || (() => import('./components/SchoolMap.js'));
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  const policy = createViewSwapPolicy();
  const latestSamples = new Map();
  const cleanups = [];
  let schoolMap3d = null;
  let booted3d = false;
  let disposed = false;
  let transitioning = false;
  let settleTimer = null;
  let readyMessageTimer = null;
  let feedUnavailable = false;

  function announce(kind) {
    const text = announcements[kind];
    if (!text) return;
    // Clearing first keeps assistive tech from ignoring a repeated region
    // write when the same text is ever announced again.
    announcerOutput.textContent = '';
    announcerOutput.textContent = text;
  }

  function updateSwapControl() {
    const snapshot = policy.getSnapshot();
    swapControl.hidden = !snapshot.swapVisible;
    swapControl.setAttribute('aria-label', swapLabels[snapshot.swapDestination]);
    swapChip.textContent = swapLabels[snapshot.swapDestination];
  }

  function renderViewStatus() {
    const { map3d } = policy.getSnapshot();
    if (map3d === 'failed') {
      viewStatusOutput.textContent = '3D view unavailable';
      viewStatusOutput.hidden = false;
    } else if (map3d === 'warming') {
      viewStatusOutput.textContent = '3D view loading…';
      viewStatusOutput.hidden = false;
    } else if (readyMessageTimer !== null) {
      viewStatusOutput.textContent = announcements.ready3d;
      viewStatusOutput.hidden = false;
    } else {
      viewStatusOutput.textContent = '';
      viewStatusOutput.hidden = true;
    }
  }

  function renderFeedStatus() {
    const connected = tramFeed.isConnectionHealthy();
    const hasSamples = latestSamples.size > 0;

    let text;
    if (feedUnavailable && !hasSamples) {
      text = 'Tram data unavailable';
    } else if (!connected) {
      text = hasSamples ? 'Offline · last known positions' : 'Connecting to tram data';
    } else if (!hasSamples) {
      text = 'Waiting for tram data';
    } else {
      const now = Date.now();
      const ages = [...latestSamples.values()].map((sample) => now - Date.parse(sample.current.timestamp));
      const freshCount = ages.filter((age) => age <= staleSampleAfterMs).length;
      if (freshCount === trackedTramIds.length) text = 'Live tram positions';
      else if (freshCount) text = ages.length > freshCount ? '1 tram live · 1 last known' : '1 tram live';
      else text = `Last update ${Math.round(Math.min(...ages) / 1000)}s ago`;
    }

    feedStatusOutput.textContent = text;
  }

  // The panes keep a shared layout grid; role classes decide geometry and
  // each map keeps its own instance, camera, and selection across swaps.
  function applyRoles(primary, { animate = true } = {}) {
    const canAnimate = animate && !reducedMotion.matches && policy.getSnapshot().map3d === 'ready';
    const startRects = canAnimate ? capturePaneRects() : null;
    settleTransition();

    pane2d.classList.toggle('role-main', primary === 'map2d');
    pane2d.classList.toggle('role-tile', primary === 'map3d');
    pane3d.classList.toggle('role-main', primary === 'map3d');
    pane3d.classList.toggle('role-tile', primary === 'map2d');
    pane2d.inert = primary !== 'map2d';
    pane3d.inert = primary !== 'map3d';

    campusMap.setInteractive(primary === 'map2d');
    schoolMap3d?.setPresentation(primary === 'map3d' ? 'primary' : 'preview');

    updateSwapControl();

    if (startRects) {
      // The promoted pane flies above the demoted one.
      (primary === 'map3d' ? pane3d : pane2d).classList.add('rising');
      animatePanesFrom(startRects);
    }
  }

  function capturePaneRects() {
    return new Map([
      [pane2d, pane2d.getBoundingClientRect()],
      [pane3d, pane3d.getBoundingClientRect()],
    ]);
  }

  // Compositor-only move between slots: the class flip above already applied
  // the final layout, then a transient inverse transform places each pane at
  // its old rect and transitions back to identity. Layout dimensions are
  // stable during the flight, so renderer sizing never reallocates per frame.
  function animatePanesFrom(startRects) {
    for (const [pane, from] of startRects) {
      if (from.width === 0 || from.height === 0) continue;
      const to = pane.getBoundingClientRect();
      pane.style.transform = `translate(${from.left - to.left}px, ${from.top - to.top}px)` +
        ` scale(${from.width / to.width}, ${from.height / to.height})`;
      void pane.offsetHeight;
      pane.classList.add('moving');
      pane.style.transform = '';
    }
    transitioning = true;
    settleTimer = window.setTimeout(settleTransition, swapMotionMs + settleGraceMs);
  }

  // Roles are final the moment classes flip, so settling only clears motion
  // state. Called on transition end, as a timeout backstop, and on resize or
  // interruption, which guarantees a settled role without depending on
  // transitionend firing.
  function settleTransition() {
    if (settleTimer !== null) {
      window.clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (!transitioning) return;
    transitioning = false;
    for (const pane of [pane2d, pane3d]) {
      pane.classList.remove('moving', 'rising');
      pane.style.transform = '';
    }
  }

  function onPaneTransitionEnd(event) {
    if (event.target === event.currentTarget && event.propertyName === 'transform' && transitioning) settleTransition();
  }

  function onMap3dReady() {
    const action = policy.map3dReady();
    if (action.reveal) pane3d.classList.remove('warming');
    if (action.announce) {
      announce(action.announce);
      readyMessageTimer = window.setTimeout(() => {
        readyMessageTimer = null;
        renderViewStatus();
      }, readyMessageMs);
    }
    renderViewStatus();
    updateSwapControl();
    if (action.promote) applyRoles('map3d');
  }

  // Can fire during SchoolMap construction, so this handler never depends on
  // the assigned schoolMap3d reference. SchoolMap tears itself down; the
  // coordinator only removes the pane and control from the page.
  function onMap3dFailed() {
    if (disposed) return;
    const action = policy.map3dFailed();
    window.clearTimeout(readyMessageTimer);
    readyMessageTimer = null;
    if (action.announce) announce(action.announce);
    if (window.schoolMapInstance === schoolMap3d) delete window.schoolMapInstance;
    schoolMap3d = null;
    applyRoles('map2d', { animate: false });
    renderViewStatus();
    updateSwapControl();
    pane3d.remove();
    swapControl.remove();
  }

  function boot3d() {
    if (booted3d || disposed) return;
    booted3d = true;

    loadSchoolMap().then(({ default: SchoolMap }) => {
      if (disposed) return;

      let constructed;
      try {
        constructed = new SchoolMap(pane3d, {
          tramFeed,
          presentation: 'preview',
          showLoadingUI: false,
          onReady: onMap3dReady,
          onFailure: onMap3dFailed,
        });
      } catch (error) {
        console.error('3D view construction failed:', error);
        onMap3dFailed();
        return;
      }

      // A constructor-path failure already ran onMap3dFailed; keep the
      // instance only when the view still exists.
      if (policy.getSnapshot().map3d === 'failed') return;
      schoolMap3d = constructed;
      window.schoolMapInstance = constructed;
    }).catch((error) => {
      console.error('3D module failed to load:', error);
      onMap3dFailed();
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    window.clearTimeout(readyMessageTimer);
    settleTransition();
    for (const cleanup of cleanups.splice(0)) cleanup();
    window.removeEventListener('resize', settleTransition);
    swapControl.removeEventListener('click', onSwap);
    for (const pane of [pane2d, pane3d]) {
      pane.removeEventListener('transitionend', onPaneTransitionEnd);
    }
    campusMap.dispose();
    if (window.schoolMapInstance === schoolMap3d) delete window.schoolMapInstance;
    schoolMap3d?.dispose();
    schoolMap3d = null;
  }

  // The 2D view mounts eagerly: the inline artwork is already in the pane, so
  // input, markers, and status work before any 3D code loads.
  const campusMap = createCampusMap(pane2d, {
    interactive: true,
    onGestureStart: () => policy.gestureStart(),
    onGestureEnd: () => {
      if (disposed) return;
      const { promote } = policy.gestureEnd();
      if (promote) applyRoles('map3d');
    },
  });

  for (const tramId of trackedTramIds) {
    cleanups.push(tramFeed.subscribeTram(tramId, (sample) => {
      latestSamples.set(tramId, sample);
      campusMap.setTramPosition(tramId, sample.current);
      renderFeedStatus();
    }));
  }

  cleanups.push(tramFeed.onConnectionChange((connected) => {
    if (connected) feedUnavailable = false;
    renderFeedStatus();
  }));
  cleanups.push(tramFeed.onError(() => {
    feedUnavailable = true;
    renderFeedStatus();
  }));

  function onSwap() {
    const action = policy.requestSwap();
    if (action.swapped) applyRoles(action.primary);
  }

  swapControl.addEventListener('click', onSwap);

  for (const pane of [pane2d, pane3d]) {
    pane.addEventListener('transitionend', onPaneTransitionEnd);
  }

  window.addEventListener('resize', settleTransition);

  function start() {
    renderFeedStatus();
    renderViewStatus();
    updateSwapControl();

    const statusTicker = window.setInterval(renderFeedStatus, statusTickMs);
    cleanups.push(() => window.clearInterval(statusTicker));

    // Two animation frames give the inline 2D map an actual rendering
    // opportunity before the 3D module download starts competing for it.
    window.requestAnimationFrame(() => window.requestAnimationFrame(boot3d));
  }

  return {
    start,
    dispose,
    getSchoolMap: () => schoolMap3d,
  };
}

export default createViewCoordinator;
