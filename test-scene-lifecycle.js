import assert from 'node:assert/strict';
import test from 'node:test';
import SceneLifecycle from './src/components/SceneLifecycle.js';

test('readiness requires a visible frame after the last required asset attaches', () => {
  const reports = [];
  const lifecycle = new SceneLifecycle({ onReady: (detail) => reports.push(detail) });
  lifecycle.setPaneSize(320, 220);
  lifecycle.markAssetAttached('school_main');
  lifecycle.markAssetAttached('school_secondary');
  lifecycle.markAssetAttached('tram_1');
  lifecycle.markFirstFrameRendered(320, 220);
  lifecycle.markAssetAttached('tram_2');
  lifecycle.markFirstFrameRendered(0, 0);
  assert.equal(lifecycle.ready, false);
  assert.equal(reports.length, 0);

  lifecycle.markFirstFrameRendered(320, 220);
  lifecycle.markFirstFrameRendered(320, 220);
  assert.equal(lifecycle.ready, true);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].paneSize, { width: 320, height: 220 });
});

test('preview limits draw frequency and pixel ratio without changing the primary budget', () => {
  const lifecycle = new SceneLifecycle();
  lifecycle.markDrawn(1);
  lifecycle.setPresentation('preview');
  assert.equal(lifecycle.shouldDrawNow(80), false);
  assert.equal(lifecycle.shouldDrawNow(85), true);
  assert.equal(lifecycle.pixelRatioFor('preview', 3), 1);

  lifecycle.setPresentation('primary');
  assert.equal(lifecycle.shouldDrawNow(2), true);
  assert.equal(lifecycle.pixelRatioFor('primary', 3), 2);
});
