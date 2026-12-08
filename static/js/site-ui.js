(function () {
  'use strict';
  var back = document.getElementById('backToTop');
  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  var active = null;
  function hidePreview() {
    if (!active) return;
    active.preview.classList.remove('is-open');
    active.trigger.appendChild(active.preview);
    active = null;
  }
  function placePreview() {
    if (!active) return;
    var rect = active.trigger.getBoundingClientRect();
    var pop = active.preview;
    var width = pop.offsetWidth, height = pop.offsetHeight;
    pop.style.left = Math.max(12, Math.min(rect.left, document.documentElement.clientWidth - width - 12)) + 'px';
    pop.style.top = Math.max(12, Math.min(rect.top - height - 10, window.innerHeight - height - 12)) + 'px';
  }
  function showPreview(trigger) {
    if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
    if (active && active.trigger === trigger) return;
    hidePreview();
    var pop = trigger.querySelector('.bb-image-preview, .post-image-preview');
    if (!pop) return;
    active = { trigger: trigger, preview: pop };
    document.body.appendChild(pop);
    pop.classList.add('is-open');
    var img = pop.querySelector('img');
    if (img && img.dataset.src) {
      img.addEventListener('load', placePreview, { once: true });
      img.src = img.dataset.src;
      img.removeAttribute('data-src');
    }
    placePreview();
  }
  document.addEventListener('pointerover', function (e) {
    var trigger = e.target.closest('.bb-image-trigger, .post-image-trigger');
    if (trigger) showPreview(trigger);
  });
  document.addEventListener('focusin', function (e) {
    var trigger = e.target.closest('.bb-image-trigger, .post-image-trigger');
    if (trigger) showPreview(trigger);
  });
  ['pointerout', 'focusout'].forEach(function (type) {
    document.addEventListener(type, function (e) {
      if (active && active.trigger.contains(e.target) && !active.trigger.contains(e.relatedTarget)) hidePreview();
    });
  });
  function onScroll() {
    if (back) back.classList.toggle('visible', window.scrollY > 120);
    hidePreview();
  }
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', hidePreview, { passive: true });
  onScroll();
  if (back) back.addEventListener('click', function () {
    window.scrollTo({ top: 0, behavior: reduced.matches ? 'auto' : 'smooth' });
  });
  var menu = document.getElementById('menu-label');
  var check = document.getElementById('menu-check');
  if (menu && check) {
    function syncMenu() { menu.setAttribute('aria-expanded', String(check.checked)); }
    menu.addEventListener('click', function () { check.checked = !check.checked; syncMenu(); });
    check.addEventListener('change', syncMenu);
    syncMenu();
  }
})();
