(function () {
  'use strict';
  var K = window.KoobaiRun;
  if (!K) return;
  var job, sdkJob, codeJob;
  var button = document.getElementById('exercise-map-load');
  var status = document.getElementById('exercise-map-status');
  status.textContent = '正在加载地图…';
  function script(src) {
    return new Promise(function (resolve, reject) {
      var el = document.createElement('script');
      el.src = src; el.onload = resolve;
      el.onerror = function () { el.remove(); reject(new Error('Script unavailable')); };
      document.head.appendChild(el);
    });
  }
  var lazyMap = { flyTo: function (id) { return load().then(function () { K.map.flyTo(id); }).catch(function () {}); } };
  K.map = lazyMap;
  function load() {
    if (job) return job;
    button.hidden = true; button.disabled = true; status.textContent = '正在加载地图…';
    if (!sdkJob) {
      var css = document.createElement('link'); css.rel = 'stylesheet';
      css.href = 'https://api.mapbox.com/mapbox-gl-js/v3.20.0/mapbox-gl.css';
      document.head.appendChild(css);
      sdkJob = script('https://api.mapbox.com/mapbox-gl-js/v3.20.0/mapbox-gl.js').catch(function (e) { sdkJob = null; css.remove(); throw e; });
    }
    if (!codeJob) codeJob = script('/js/exercise-map.js?v=20261208-1').catch(function (e) { codeJob = null; throw e; });
    job = Promise.all([sdkJob, codeJob, K.ensureTracks(K.ui ? K.ui.currentYear : Object.keys(K.tracks).sort().pop())])
      .then(function () { return window.initExerciseMap(); })
      .then(function () { K.mapLoaded = true; button.hidden = true; status.textContent = ''; document.dispatchEvent(new Event('exercise:mapready')); })
      .catch(function () {
        job = null; K.map = lazyMap;
        status.textContent = '地图暂时无法加载，运动记录仍可正常查看。';
        button.hidden = false; button.disabled = false; button.textContent = '重试地图';
        throw new Error('Map unavailable');
      });
    return job;
  }
  button.addEventListener('click', function () { load().catch(function () {}); });
  K.openMap = load;
  document.addEventListener('exercise:ready', function () {
    var id = new URLSearchParams(location.search).get('run') || (location.hash.match(/^#run-(\d+)$/) || [])[1];
    if (!id) { load().catch(function () {}); return; }
    var run = K.data.find(function (r) { return String(Number(r.run_id)) === String(Number(id)); });
    if (!run) { load().catch(function () {}); return; }
    K.ui.setYear(run.start_date_local.slice(0, 4)).then(function (ok) {
      if (!ok) throw new Error('Activity unavailable');
      var matching = K.data.filter(function (r) { return r.start_date_local.startsWith(K.ui.currentYear); });
      K.ui.visibleRunCount = Math.max(12, matching.indexOf(run) + 1);
      return K.ui.renderRunList();
    }).then(function () {
      var card = Array.from(document.querySelectorAll('.runCard')).find(function (node) { return Number(node.dataset.runId) === Number(id); });
      if (card) card.scrollIntoView({ block: 'center', behavior: 'auto' });
      return lazyMap.flyTo(id);
    }).catch(function () {});
  });
})();
