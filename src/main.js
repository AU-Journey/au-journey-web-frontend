import './style.css';
import { getTramFeed } from './services/TramFeedService.js';
import { createViewCoordinator } from './viewCoordinator.js';

// Eager bootstrap: the shared GPS session plus the 2D campus map render from
// the inline artwork before any 3D module downloads. SchoolMap loads through
// a dynamic import inside the coordinator once the 2D page had a rendering
// opportunity, keeping Three.js and GSAP out of the eager entry chunk.
const tramFeed = getTramFeed();

const coordinator = createViewCoordinator({
  stage: document.querySelector('.tram-stage'),
  tramFeed,
});

coordinator.start();

// Expose the shared GPS session for debugging and developer entry points
window.tramFeed = tramFeed;

// Legacy development entry points from the standalone 3D entry. Each helper
// waits for the lazily constructed 3D view.
const requireSchoolMap = () => {
  const schoolMap = coordinator.getSchoolMap();
  if (!schoolMap) console.warn('3D view is not ready yet');
  return schoolMap;
};

window.startTramTracking = () => {
  const schoolMap = requireSchoolMap();
  if (!schoolMap) return null;

  schoolMap.tramStatusDisplay?.show();

  let index = 0;
  const trackingInterval = setInterval(() => {
    if (index < schoolMap.gpsPoints.length) {
      const gps = schoolMap.gpsPoints[index];
      schoolMap.updateTramPositionFromLiveGPS(gps.lat, gps.lon);
      index++;
    } else {
      index = 0; // Loop back to start
    }
  }, 2000); // Move every 2 seconds for realistic tracking

  window.tramTrackingInterval = trackingInterval;
  return trackingInterval;
};

window.stopTramTracking = () => {
  if (window.tramTrackingInterval) {
    clearInterval(window.tramTrackingInterval);
    window.tramTrackingInterval = null;
  }
};

window.testStopDetection = () => {
  const schoolMap = requireSchoolMap();
  if (!schoolMap) return;

  const stops = [
    { name: 'MSM Building', lat: 13.612263, lon: 100.836828 },
    { name: 'IT Building', lat: 13.613051, lon: 100.834310 },
    { name: 'AU Mall', lat: 13.613202, lon: 100.833545 },
    { name: 'Queen of Sheba', lat: 13.614444, lon: 100.831560 }
  ];

  let stopIndex = 0;
  const testInterval = setInterval(() => {
    if (stopIndex < stops.length) {
      const stop = stops[stopIndex];
      schoolMap.updateTramPositionFromLiveGPS(stop.lat, stop.lon);
      stopIndex++;
    } else {
      clearInterval(testInterval);
    }
  }, 3000);
};

window.updateTramPos = (lat, lon) => {
  const schoolMap = requireSchoolMap();
  if (schoolMap) schoolMap.updateTramPositionFromLiveGPS(lat, lon);
};
