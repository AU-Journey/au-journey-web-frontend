import assert from 'node:assert/strict';
import test from 'node:test';
import { createViewSwapPolicy } from './src/viewSwapPolicy.js';

test('3D readiness promotes once while the 2D map is idle', () => {
  const policy = createViewSwapPolicy();
  assert.equal(policy.getSnapshot().primary, 'map2d');

  const action = policy.map3dReady();
  assert.equal(action.reveal, true);
  assert.equal(action.announce, 'ready3d');
  assert.equal(action.promote, true);
  assert.deepEqual(policy.getSnapshot(), {
    primary: 'map3d',
    map3d: 'ready',
    swapVisible: true,
    swapDestination: 'map2d',
    gestureActive: false,
  });
  assert.equal(policy.map3dReady().announce, null, 'readiness announces once');

  // Swapping back does not rearm the automatic promotion.
  assert.deepEqual(policy.requestSwap(), { swapped: true, primary: 'map2d' });
  assert.equal(policy.gestureEnd().promote, false);
  assert.equal(policy.getSnapshot().primary, 'map2d');
});

test('an active 2D gesture defers automatic promotion until it ends', () => {
  const policy = createViewSwapPolicy();
  policy.gestureStart();

  const action = policy.map3dReady();
  assert.equal(action.promote, false);
  assert.equal(policy.getSnapshot().primary, 'map2d');

  const deferred = policy.gestureEnd();
  assert.equal(deferred.promote, true);
  assert.equal(policy.getSnapshot().primary, 'map3d');
});

test('a manual swap to 3D consumes the one automatic promotion', () => {
  const policy = createViewSwapPolicy();
  policy.gestureStart();
  policy.map3dReady();

  assert.deepEqual(policy.requestSwap(), { swapped: true, primary: 'map3d' });
  assert.equal(policy.gestureEnd().promote, false);
  assert.equal(policy.getSnapshot().primary, 'map3d');
});

test('manual swaps repeat in both directions once 3D is ready', () => {
  const policy = createViewSwapPolicy();
  policy.map3dReady();

  // Readiness already promoted 3D, so the first manual swap moves to 2D.
  const order = ['map2d', 'map3d', 'map2d', 'map3d'];
  for (const expected of order) {
    assert.deepEqual(policy.requestSwap(), { swapped: true, primary: expected });
  }
});

test('manual swaps stay unavailable while 3D is warming or failed', () => {
  const policy = createViewSwapPolicy();
  assert.equal(policy.requestSwap().swapped, false);

  const failure = policy.map3dFailed();
  assert.equal(failure.fallback, false);
  assert.equal(failure.announce, 'failed3d');
  assert.equal(policy.requestSwap().swapped, false);
  assert.equal(policy.getSnapshot().swapVisible, false);
  assert.equal(policy.getSnapshot().primary, 'map2d');
});

test('failure cancels a deferred promotion and falls back to 2D from 3D', () => {
  const policy = createViewSwapPolicy();
  policy.gestureStart();
  policy.map3dReady();
  policy.requestSwap();

  const failure = policy.map3dFailed();
  assert.equal(failure.fallback, true);
  assert.equal(failure.announce, 'failed3d');
  assert.equal(policy.getSnapshot().primary, 'map2d');
  assert.equal(policy.gestureEnd().promote, false);
});

test('failure while 3D warms up leaves the 2D view untouched', () => {
  const policy = createViewSwapPolicy();
  const failure = policy.map3dFailed();
  assert.equal(failure.fallback, false);
  assert.deepEqual(policy.getSnapshot(), {
    primary: 'map2d',
    map3d: 'failed',
    swapVisible: false,
    swapDestination: 'map3d',
    gestureActive: false,
  });
});
