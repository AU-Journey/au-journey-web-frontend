import { createCampusMap } from './campusMap.js';

const campusMap = createCampusMap(document.querySelector('.map-frame'));

// Sample positions belong to this preview entry only. Production callers
// mount without markers and write live GPS positions through
// setTramPosition.
const samplePositions = [
  { tramId: 'tram-one', latitude: 13.61272, longitude: 100.83506 },
  { tramId: 'tram-two', latitude: 13.61282, longitude: 100.83884 },
];

for (const { tramId, latitude, longitude } of samplePositions) {
  campusMap.setTramPosition(tramId, { latitude, longitude });
}
