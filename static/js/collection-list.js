(function () {
  'use strict';
  var list = document.getElementById('collection-list');
  if (!list) return;
  var counts = JSON.parse(list.dataset.counts), cache = new Map();
  var more = document.getElementById('collection-more'), status = document.getElementById('collection-status');
  var year = 'all', next = 1, token = 0, failed = null;
  function sync() {
    document.querySelectorAll('#year-nav .button').forEach(function (btn) {
      var active = (btn.dataset.value || 'all') === year;
      btn.classList.toggle('selected', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    more.hidden = next * 24 >= (counts[year] || 0);
  }
  function request(target, page, replace) {
    var id = ++token, key = target + '/' + page;
    failed = null; list.setAttribute('aria-busy', 'true'); more.disabled = true;
    status.textContent = '正在加载…';
    if (!cache.has(key)) cache.set(key, fetch(list.dataset.base + '/' + key + '.json').then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).catch(function (e) { cache.delete(key); throw e; }));
    return cache.get(key).then(function (data) {
      if (id !== token) return;
      var template = document.createElement('template'); template.innerHTML = data.items.join('');
      if (replace) list.replaceChildren(template.content);
      else list.appendChild(template.content);
      year = target; next = page + 1; sync();
      status.textContent = ''; more.textContent = '加载更多';
    }).catch(function () {
      if (id !== token) return;
      failed = { year: target, page: page, replace: replace };
      status.textContent = '暂时无法加载，已显示的内容仍保留。';
      more.hidden = false; more.textContent = '重试加载';
    }).finally(function () {
      if (id === token) { list.removeAttribute('aria-busy'); more.disabled = false; }
    });
  }
  document.getElementById('year-nav').addEventListener('click', function (e) {
    var btn = e.target.closest('button[data-value]');
    if (btn) request(btn.dataset.value || 'all', 0, true);
  });
  more.addEventListener('click', function () {
    if (failed) request(failed.year, failed.page, failed.replace);
    else request(year, next, false);
  });
  sync();
})();
