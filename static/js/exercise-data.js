(function () {
  'use strict';
  var K = window.KoobaiRun;
  if (!K) return;
  var dataJob, tracks = new Map(), cards = new Map();
  function json(url) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }
  K.ensureData = function () {
    if (!dataJob) dataJob = json(K.metaUrl).then(function (data) {
      K.data = data;
      return data;
    }).catch(function (error) { dataJob = null; throw error; });
    return dataJob;
  };
  K.ensureTracks = function (year) {
    var years = year === 'All' ? Object.keys(K.tracks) : [String(year)];
    return K.ensureData().then(function () {
      return Promise.all(years.map(function (y) {
        if (!K.tracks[y]) return;
        if (!tracks.has(y)) tracks.set(y, json(K.tracks[y]).then(function (geometry) {
          // Legacy activity IDs can exceed Number.MAX_SAFE_INTEGER. Match the
          // same numeric normalization used by existing cards and deep links.
          var normalized = new Map(Object.keys(geometry).map(function (id) { return [String(Number(id)), geometry[id]]; }));
          K.data.forEach(function (r) {
            var line = normalized.get(String(Number(r.run_id)));
            if (line !== undefined) r.summary_polyline = line;
          });
        }).catch(function (error) { tracks.delete(y); throw error; }));
        return tracks.get(y);
      }));
    });
  };
  K.cardHTML = function (run) {
    var chunk = Math.floor(run._card / 24);
    if (!cards.has(chunk)) cards.set(chunk, json(K.cardBase + '/' + chunk + '.json').catch(function (error) {
      cards.delete(chunk); throw error;
    }));
    return cards.get(chunk).then(function (data) {
      if (typeof data.items[run._card % 24] !== 'string') throw new Error('Missing activity');
      return data.items[run._card % 24];
    });
  };
})();
