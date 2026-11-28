// viewSwapPolicy.js
// Pure decision core for the 2D-first view coordinator: which view owns the
// main slot, the single automatic 3D promotion per page load, gesture
// deferral of that promotion, and the 3D failure fallback. No DOM and no
// rendering imports so focused checks run on plain Node. The page coordinator
// in viewCoordinator.js applies the returned actions and owns all motion.

export function createViewSwapPolicy() {
  const state = {
    primary: 'map2d',
    // warming | ready | failed. Construction begins right after the first 2D
    // paint, so the 3D view starts in warm-up rather than absent.
    map3d: 'warming',
    gestureActive: false,
    autoPromotionDone: false,
    promotionPending: false,
    readyAnnounced: false,
    failureAnnounced: false,
  };

  // The one automatic promotion per page load. A manual move of 3D into the
  // main slot marks the same flag, so a later gesture end cannot yank the
  // view a second time.
  function promoteAuto() {
    if (state.map3d !== 'ready' || state.primary === 'map3d' || state.autoPromotionDone) {
      return false;
    }
    state.primary = 'map3d';
    state.autoPromotionDone = true;
    return true;
  }

  return {
    gestureStart() {
      state.gestureActive = true;
      return { promote: false };
    },

    gestureEnd() {
      state.gestureActive = false;
      if (!state.promotionPending) return { promote: false };
      state.promotionPending = false;
      return { promote: promoteAuto() };
    },

    map3dReady() {
      if (state.map3d !== 'warming') {
        return { reveal: false, announce: null, promote: false };
      }
      state.map3d = 'ready';

      const announce = state.readyAnnounced ? null : 'ready3d';
      state.readyAnnounced = true;

      let promote = false;
      if (!state.autoPromotionDone && state.primary === 'map2d') {
        // An active 2D gesture defers promotion until it ends. An open
        // building label is not a gesture and never defers anything.
        if (state.gestureActive) state.promotionPending = true;
        else promote = promoteAuto();
      }

      return { reveal: true, announce, promote };
    },

    map3dFailed() {
      if (state.map3d === 'failed') return { fallback: false, announce: null };
      state.map3d = 'failed';
      state.promotionPending = false;

      const announce = state.failureAnnounced ? null : 'failed3d';
      state.failureAnnounced = true;

      const fallback = state.primary === 'map3d';
      state.primary = 'map2d';
      return { fallback, announce };
    },

    requestSwap() {
      if (state.map3d !== 'ready') return { swapped: false };
      state.primary = state.primary === 'map2d' ? 'map3d' : 'map2d';
      if (state.primary === 'map3d') {
        state.autoPromotionDone = true;
        state.promotionPending = false;
      }
      return { swapped: true, primary: state.primary };
    },

    getSnapshot() {
      return {
        primary: state.primary,
        map3d: state.map3d,
        swapVisible: state.map3d === 'ready',
        swapDestination: state.primary === 'map2d' ? 'map3d' : 'map2d',
        gestureActive: state.gestureActive,
      };
    },
  };
}

export default createViewSwapPolicy;
