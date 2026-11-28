const toRadians = Math.PI / 180;
const minZoom = 0.8;
const maxZoom = 4;
const defaultBearing = 73;
const dragThreshold = 5;
const rotateDragFactor = 0.3;
const keyboardStep = 42;
const wheelZoomFactor = 1.15;
const wheelSettleMs = 200;
const labelMargin = 8;
const labelGap = 8;

const interactiveDescription =
  'Drag to pan. Shift-drag to rotate, or turn with two fingers. Arrow keys pan, brackets rotate, plus and minus zoom, and Home resets the view.';

// Local meter approximation for WGS84 coordinates at the campus latitude.
// The basemap uses this same origin, scale, and bearing.
export function projectPosition(latitude, longitude) {
  const east = (longitude - 100.8358) * 108189;
  const south = (13.6131 - latitude) * 111320;
  const bearing = defaultBearing * toRadians;

  return {
    x: 280 + east * Math.cos(bearing) - south * Math.sin(bearing),
    y: 610 + east * Math.sin(bearing) + south * Math.cos(bearing),
  };
}

// Feed tram ids (tram_1, tram_2) and the artwork marker ids (tram-one,
// tram-two) both resolve to a marker group.
const tramMarkerIds = {
  'tram-one': 'tram-one',
  tram_1: 'tram-one',
  'tram-two': 'tram-two',
  tram_2: 'tram-two',
};

const paneChrome = `
  <button type="button" class="place" hidden><output aria-live="polite"></output></button>

  <div class="map-tools" role="group" aria-label="Map controls">
    <button type="button" id="map-reset" aria-label="Reset map view" title="Reset map view. Shift-drag or turn with two fingers to rotate.">
      <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none">
        <circle cx="12" cy="12" r="10" stroke="#cdd8ce"/>
        <g class="north-needle">
          <path d="m12 4 4 12-4-2.5L8 16Z" fill="#9a374a"/>
          <path d="m12 20-4-4 4-2.5 4 2.5Z" fill="#62796b"/>
        </g>
      </svg>
    </button>
    <button type="button" id="zoom-in" aria-label="Zoom in">
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
        <path d="M4 9h10M9 4v10"/>
      </svg>
    </button>
    <button type="button" id="zoom-out" aria-label="Zoom out">
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
        <path d="M4 9h10"/>
      </svg>
    </button>
  </div>
`;

// The Vite HTML transform supplies the drawing before JavaScript loads.
export function createCampusMap(frame, options = {}) {
  const { onGestureStart, onGestureEnd } = options;
  let interactive = options.interactive !== false;
  let disposed = false;

  const map = frame.querySelector(':scope > .map-art');
  if (!map) throw new Error('Campus map host is missing its inline SVG');
  frame.insertAdjacentHTML('beforeend', paneChrome);
  frame.classList.add('map-frame');

  const world = map.querySelector('#map-world');
  const place = frame.querySelector('.place');
  const placeOutput = place.querySelector('output');
  const tools = frame.querySelector('.map-tools');
  const compass = tools.querySelector('.north-needle');
  const resetButton = tools.querySelector('#map-reset');
  const zoomIn = tools.querySelector('#zoom-in');
  const zoomOut = tools.querySelector('#zoom-out');
  const buildings = map.querySelectorAll('.buildings [role=button]');
  const mapText = Array.from(map.querySelectorAll('.building-codes text, .tram-markers text'), (element) => ({
    element,
    anchor: `${element.getAttribute('x') ?? 0} ${element.getAttribute('y') ?? 0}`,
  }));

  // Markers stay hidden until the first position write, so a production mount
  // starts with no sample positions.
  const markerRoots = new Map();
  for (const marker of map.querySelectorAll('.tram-markers g[id]')) {
    marker.style.display = 'none';
    markerRoots.set(marker.id, marker);
  }

  const { x, y, width, height } = map.viewBox.baseVal;
  const center = { x: x + width / 2, y: y + height / 2 };
  const camera = { x: center.x, y: center.y, zoom: 1, angle: 0 };
  let textAngle = 0;
  const pointers = new Map();
  let dragStart;
  let dragged = false;
  let selectedBuilding;
  let selectedBox;
  let gestureActive = false;
  let wheelTimer = null;
  let lastWidth = frame.clientWidth;
  let lastHeight = frame.clientHeight;

  function setTramPosition(tramId, position) {
    if (disposed) return false;
    const marker = markerRoots.get(tramMarkerIds[tramId] ?? tramId);
    const latitude = position?.latitude ?? position?.lat;
    const longitude = position?.longitude ?? position?.lon;
    if (!marker || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return false;

    const projected = projectPosition(latitude, longitude);
    marker.setAttribute('transform', `translate(${projected.x} ${projected.y})`);
    marker.style.display = '';
    return true;
  }

  function renderCamera() {
    world.setAttribute('transform',
      `translate(${camera.x} ${camera.y}) rotate(${camera.angle}) scale(${camera.zoom}) translate(${-center.x} ${-center.y})`);
    // Positions follow the map, while glyphs counter-rotate around their anchors.
    if (textAngle !== camera.angle) {
      textAngle = camera.angle;
      for (const { element, anchor } of mapText) {
        element.setAttribute('transform', `rotate(${-textAngle} ${anchor})`);
      }
    }
    compass.style.transform = `rotate(${defaultBearing + camera.angle}deg)`;
    zoomIn.disabled = camera.zoom >= maxZoom;
    zoomOut.disabled = camera.zoom <= minZoom;
    updateLabelAnchor();
  }

  function resetCamera() {
    Object.assign(camera, { x: center.x, y: center.y, zoom: 1, angle: 0 });
    renderCamera();
  }

  function moveCamera(from, to, zoomFactor = 1, rotation = 0) {
    const zoom = Math.max(minZoom, Math.min(maxZoom, camera.zoom * zoomFactor));
    const scale = zoom / camera.zoom;
    const angle = rotation * toRadians;
    const offsetX = (camera.x - from.x) * scale;
    const offsetY = (camera.y - from.y) * scale;

    camera.x = to.x + offsetX * Math.cos(angle) - offsetY * Math.sin(angle);
    camera.y = to.y + offsetX * Math.sin(angle) + offsetY * Math.cos(angle);
    camera.zoom = zoom;
    camera.angle = (camera.angle + rotation) % 360;
    renderCamera();
  }

  function mapPoint(event) {
    return new DOMPoint(event.clientX, event.clientY).matrixTransform(map.getScreenCTM().inverse());
  }

  function readGesture() {
    const [first, second] = pointers.values();
    const dx = second.point.x - first.point.x;
    const dy = second.point.y - first.point.y;

    return {
      center: { x: (first.point.x + second.point.x) / 2, y: (first.point.y + second.point.y) / 2 },
      distance: Math.max(Math.hypot(dx, dy), 1),
      angle: Math.atan2(dy, dx),
    };
  }

  function beginGesture() {
    if (gestureActive) return;
    gestureActive = true;
    onGestureStart?.();
  }

  function endGesture() {
    if (!gestureActive) return;
    gestureActive = false;
    onGestureEnd?.();
  }

  function endGestureIfIdle() {
    if (!pointers.size && wheelTimer === null) endGesture();
  }

  // Clears every tracked pointer and closes the gesture, used by pointer
  // cancellation, mode changes, device resize, and disposal.
  function releasePointers() {
    for (const id of pointers.keys()) {
      try {
        map.releasePointerCapture(id);
      } catch {
        // Capture can already be released by the browser.
      }
    }
    pointers.clear();
    dragged = false;
    clearTimeout(wheelTimer);
    wheelTimer = null;
    endGesture();
  }

  function showBuilding(building) {
    selectedBuilding?.classList.remove('selected');
    selectedBuilding = building;
    selectedBox = building ? building.getBBox() : null;
    place.hidden = !building || !interactive;
    if (building) {
      building.classList.add('selected');
      const buildingName = building.getAttribute('aria-label');
      placeOutput.textContent = buildingName;
      place.setAttribute('aria-label', `Dismiss ${buildingName} label`);
      updateLabelAnchor();
    }
  }

  function toggleBuilding(building) {
    showBuilding(building === selectedBuilding ? null : building);
  }

  function closeBuilding() {
    const previousBuilding = selectedBuilding;
    showBuilding(null);
    previousBuilding?.focus();
  }

  // The label tracks the transformed top edge of the selected footprint, so it
  // stays upright while the map pans, zooms, and rotates, and clamps inside
  // the pane. Repositions run on camera changes and pane resize.
  function updateLabelAnchor() {
    if (place.hidden || !selectedBuilding) return;
    const matrix = world.getScreenCTM();
    if (!matrix) return;

    const frameRect = frame.getBoundingClientRect();
    const corners = [
      new DOMPoint(selectedBox.x, selectedBox.y),
      new DOMPoint(selectedBox.x + selectedBox.width, selectedBox.y),
      new DOMPoint(selectedBox.x, selectedBox.y + selectedBox.height),
      new DOMPoint(selectedBox.x + selectedBox.width, selectedBox.y + selectedBox.height),
    ].map((point) => point.matrixTransform(matrix));

    const left = Math.min(corners[0].x, corners[1].x, corners[2].x, corners[3].x);
    const right = Math.max(corners[0].x, corners[1].x, corners[2].x, corners[3].x);
    const top = Math.min(corners[0].y, corners[1].y, corners[2].y, corners[3].y);

    const height = place.offsetHeight;
    const halfWidth = place.offsetWidth / 2;
    const leftmost = labelMargin + halfWidth;
    const rightmost = frame.clientWidth - labelMargin - halfWidth;
    let x = (left + right) / 2 - frameRect.left - frame.clientLeft;
    let y = top - frameRect.top - frame.clientTop - labelGap;

    x = rightmost < leftmost ? frame.clientWidth / 2 : Math.min(Math.max(x, leftmost), rightmost);
    y = Math.max(y, labelMargin + height);
    y = Math.min(y, Math.max(frame.clientHeight - labelMargin, labelMargin + height));
    place.style.transform = `translate(${x}px, ${y}px) translate(-50%, -100%)`;
  }

  function onPointerDown(event) {
    if (!interactive || event.button !== 0 || pointers.size === 2) return;
    const point = mapPoint(event);
    if (!pointers.size) {
      dragged = false;
      dragStart = { x: event.clientX, y: event.clientY };
    }
    pointers.set(event.pointerId, { point, building: event.target.closest('.buildings [role=button]') });
    map.setPointerCapture(event.pointerId);
    if (pointers.size === 2) dragged = true;
    beginGesture();
  }

  function onPointerMove(event) {
    if (!interactive) return;
    const active = pointers.get(event.pointerId);
    if (!active) return;
    const next = mapPoint(event);

    if (pointers.size === 2) {
      const before = readGesture();
      active.point = next;
      const after = readGesture();
      moveCamera(before.center, after.center, after.distance / before.distance, (after.angle - before.angle) / toRadians);
      return;
    }

    if (!dragged && Math.hypot(event.clientX - dragStart.x, event.clientY - dragStart.y) < dragThreshold) return;
    dragged = true;
    const previous = active.point;
    active.point = next;
    if (event.shiftKey && event.pointerType === 'mouse') {
      moveCamera(center, center, 1, (next.x - previous.x) * rotateDragFactor);
    } else {
      moveCamera(previous, next);
    }
  }

  function onPointerUp(event) {
    if (!interactive) return;
    const pointer = pointers.get(event.pointerId);
    if (!pointer) return;
    if (!dragged) toggleBuilding(pointer.building);
    pointers.delete(event.pointerId);
    endGestureIfIdle();
  }

  function onPointerCancel(event) {
    if (pointers.delete(event.pointerId)) endGestureIfIdle();
  }

  function onWheel(event) {
    if (!interactive) return;
    event.preventDefault();
    beginGesture();
    clearTimeout(wheelTimer);
    const anchor = mapPoint(event);
    moveCamera(anchor, anchor, event.deltaY < 0 ? wheelZoomFactor : 1 / wheelZoomFactor);
    wheelTimer = setTimeout(() => {
      wheelTimer = null;
      endGestureIfIdle();
    }, wheelSettleMs);
  }

  function onKeyDown(event) {
    if (!interactive) return;
    const building = event.target.closest('.buildings [role=button]');
    if (building && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      toggleBuilding(building);
      return;
    }
    if (event.key === 'Escape') {
      closeBuilding();
      return;
    }

    switch (event.key) {
      case '+':
      case '=': moveCamera(center, center, 1.25); break;
      case '-': moveCamera(center, center, 1 / 1.25); break;
      case '[': moveCamera(center, center, 1, -15); break;
      case ']': moveCamera(center, center, 1, 15); break;
      case 'Home': resetCamera(); break;
      case 'ArrowLeft': moveCamera(center, { x: center.x + keyboardStep, y: center.y }); break;
      case 'ArrowRight': moveCamera(center, { x: center.x - keyboardStep, y: center.y }); break;
      case 'ArrowUp': moveCamera(center, { x: center.x, y: center.y + keyboardStep }); break;
      case 'ArrowDown': moveCamera(center, { x: center.x, y: center.y - keyboardStep }); break;
      default: return;
    }
    event.preventDefault();
  }

  function applyInteractivity() {
    frame.classList.toggle('preview-mode', !interactive);
    map.setAttribute('tabindex', interactive ? '0' : '-1');
    if (interactive) {
      map.removeAttribute('aria-hidden');
      map.setAttribute('aria-description', interactiveDescription);
    } else {
      map.setAttribute('aria-hidden', 'true');
      map.removeAttribute('aria-description');
    }
    for (const building of buildings) {
      building.setAttribute('tabindex', interactive ? '0' : '-1');
    }
    if (!interactive) releasePointers();
    place.hidden = !selectedBuilding || !interactive;
    updateLabelAnchor();
  }

  function setInteractive(next) {
    const value = Boolean(next);
    if (disposed || value === interactive) return;
    interactive = value;
    applyInteractivity();
  }

  const resizeObserver = new ResizeObserver(() => {
    const resized = frame.clientWidth !== lastWidth || frame.clientHeight !== lastHeight;
    lastWidth = frame.clientWidth;
    lastHeight = frame.clientHeight;
    // Device rotation and pane changes can interrupt pointers mid-gesture.
    if (resized && pointers.size) releasePointers();
    updateLabelAnchor();
  });
  resizeObserver.observe(frame);

  map.addEventListener('pointerdown', onPointerDown);
  map.addEventListener('pointermove', onPointerMove);
  map.addEventListener('pointerup', onPointerUp);
  for (const type of ['pointercancel', 'lostpointercapture']) {
    map.addEventListener(type, onPointerCancel);
  }
  map.addEventListener('keydown', onKeyDown);
  map.addEventListener('wheel', onWheel, { passive: false });
  resetButton.addEventListener('click', resetCamera);
  zoomIn.addEventListener('click', () => moveCamera(center, center, 1.25));
  zoomOut.addEventListener('click', () => moveCamera(center, center, 1 / 1.25));
  place.addEventListener('click', closeBuilding);
  place.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeBuilding();
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    releasePointers();
    resizeObserver.disconnect();
    map.remove();
    place.remove();
    tools.remove();
  }

  applyInteractivity();
  renderCamera();

  return {
    setTramPosition,
    setInteractive,
    isInteractive: () => interactive,
    isGestureActive: () => gestureActive,
    dispose,
  };
}
