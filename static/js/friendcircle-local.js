(function () {
  'use strict';

  function initFriendCircle() {
    const root = document.getElementById('friend-circle-lite-root');
    if (!root || root.dataset.initialized === 'true') return;
    root.dataset.initialized = 'true';
    root.innerHTML = `
      <div class="articles-container" id="articles-container"></div>
      <button id="load-more-btn" type="button">显示更多</button>
      <div id="stats-container"></div>`;

    const config = window.UserConfig || {};
    const dataUrl = config.data_url || '/rss.json';
    const pageSize = Number(config.page_turning_number) || 20;
    const fallbackAvatar = config.error_img || '/favi.ico';
    const container = root.querySelector('#articles-container');
    const loadMoreButton = root.querySelector('#load-more-btn');
    const statsContainer = root.querySelector('#stats-container');
    let articles = [];
    let offset = 0;
    let modalOpener = null;
    let closeTimer = null;

    function safeExternalUrl(value, fallback) {
      try {
        const url = new URL(value, window.location.origin);
        return /^https?:$/.test(url.protocol) ? url.href : fallback;
      } catch (_) {
        return fallback;
      }
    }

    function setAvatar(image, source) {
      image.src = safeExternalUrl(source, fallbackAvatar);
      image.onerror = function () {
        image.onerror = null;
        image.src = fallbackAvatar;
      };
    }

    function openAuthorModal(selected) {
      let modal = document.getElementById('friend-circle-author-modal');
      if (!modal) {
        modal = document.createElement('div');
        modal.id = 'friend-circle-author-modal';
        modal.className = 'modal';
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        modal.setAttribute('aria-labelledby', 'modal-author-name-link');
        modal.innerHTML = `<div class="modal-content"><button class="friend-modal-close" type="button" aria-label="关闭作者动态">×</button><img id="modal-author-avatar" alt=""><a id="modal-author-name-link" target="_blank" rel="noopener"></a><div id="modal-articles-container"></div></div>`;
        document.body.appendChild(modal);
        modal.addEventListener('click', function (event) {
          if (event.target === modal) closeAuthorModal(modal);
        });
        modal.querySelector('.friend-modal-close').addEventListener('click', () => closeAuthorModal(modal));
        modal.addEventListener('keydown', function (event) {
          if (event.key === 'Escape') { event.preventDefault(); closeAuthorModal(modal); }
          if (event.key !== 'Tab') return;
          const controls = Array.from(modal.querySelectorAll('button,a[href]'));
          const first = controls[0], last = controls[controls.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        });
      }

      const avatar = modal.querySelector('#modal-author-avatar');
      const authorLink = modal.querySelector('#modal-author-name-link');
      const articleList = modal.querySelector('#modal-articles-container');
      setAvatar(avatar, selected.avatar);
      authorLink.textContent = selected.author || '未知博客';
      authorLink.href = safeExternalUrl(selected.site_url || selected.link, '#');
      articleList.innerHTML = '';
      articles.filter(item => item.author === selected.author).slice(0, 5).forEach(function (item) {
        const row = document.createElement('div');
        row.className = 'modal-article';
        const link = document.createElement('a');
        link.className = 'modal-article-title';
        link.href = safeExternalUrl(item.link, '#');
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = item.title || '未命名文章';
        const date = document.createElement('div');
        date.className = 'modal-article-date';
        date.textContent = `📅 ${(item.created || '').slice(0, 10)}`;
        row.append(link, date);
        articleList.appendChild(row);
      });
      clearTimeout(closeTimer);
      modalOpener = document.activeElement;
      modal.style.display = 'block';
      requestAnimationFrame(() => {
        modal.classList.add('modal-open');
        requestAnimationFrame(() => {
          if (modal.classList.contains('modal-open')) modal.querySelector('.friend-modal-close').focus({ preventScroll: true });
        });
      });
    }

    function closeAuthorModal(modal) {
      modal.classList.remove('modal-open');
      closeTimer = window.setTimeout(() => { modal.style.display = 'none'; }, 300);
      if (modalOpener && modalOpener.isConnected) modalOpener.focus({ preventScroll: true });
    }

    function createCard(article) {
      const card = document.createElement('article');
      card.className = 'card';
      const title = document.createElement('a');
      title.className = 'card-title';
      title.textContent = article.title || '未命名文章';
      title.href = safeExternalUrl(article.link, '#');
      title.target = '_blank'; title.rel = 'noopener noreferrer';
      const author = document.createElement('button');
      author.type = 'button';
      author.setAttribute('aria-haspopup', 'dialog');
      author.className = 'card-author';
      const avatar = document.createElement('img');
      avatar.className = 'no-lightbox';
      avatar.alt = '';
      avatar.width = 24; avatar.height = 24;
      avatar.loading = 'lazy'; avatar.decoding = 'async';
      setAvatar(avatar, article.avatar);
      author.append(avatar, document.createTextNode(article.author || '未知博客'));
      author.addEventListener('click', () => openAuthorModal(article));
      const date = document.createElement('div');
      date.className = 'card-date';
      date.textContent = (article.updated || article.created || '').slice(0, 10);
      const sequence = document.createElement('span');
      sequence.className = 'card-sequence';
      sequence.setAttribute('aria-hidden', 'true');
      sequence.textContent = String(article.floor || '');
      card.append(title, author, date, sequence);
      return card;
    }

    function renderNextPage() {
      articles.slice(offset, offset + pageSize).forEach(article => container.appendChild(createCard(article)));
      offset += pageSize;
      loadMoreButton.style.display = offset >= articles.length ? 'none' : '';
    }

    function processData(data) {
      articles = Array.isArray(data.article_data) ? data.article_data : [];
      const stats = data.statistical_data || {};
      statsContainer.innerHTML = `<div>订阅：${Number(stats.friends_num) || 0}　活跃：${Number(stats.active_num) || 0}　总文章数：${Number(stats.article_num) || articles.length}<br></div><div>更新时间：${String(stats.last_updated_time || '未知')}</div>`;
      if (!articles.length) {
        container.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:36px 12px;opacity:.7;">暂时没有可展示的订阅文章</div>';
        loadMoreButton.style.display = 'none';
        return;
      }
      renderNextPage();
    }

    const cacheKey = `friend-circle-local:${dataUrl}`;
    const cacheTimeKey = `${cacheKey}:time`;
    let failed = false, loading = false;
    function storage(method, key, value) {
      try { return localStorage[method](key, value); } catch (_) { return null; }
    }
    const cachedAt = Number(storage('getItem', cacheTimeKey) || 0);
    const cached = storage('getItem', cacheKey);
    let hasCache = false;
    if (cached && Date.now() - cachedAt < 10 * 60 * 1000) {
      try { processData(JSON.parse(cached)); hasCache = true; }
      catch (_) { storage('removeItem', cacheKey); }
    }
    function load() {
      if (loading) return;
      loading = true; failed = false;
      root.setAttribute('aria-busy', 'true');
      loadMoreButton.disabled = true;
      loadMoreButton.textContent = '正在加载…';
      fetch(dataUrl, { cache: 'no-cache' })
        .then(response => {
          if (!response.ok) throw new Error(`RSS JSON ${response.status}`);
          return response.json();
        })
        .then(data => {
          container.textContent = ''; offset = 0;
          processData(data);
          storage('setItem', cacheKey, JSON.stringify(data));
          storage('setItem', cacheTimeKey, String(Date.now()));
        })
        .catch(() => {
          failed = true;
          container.innerHTML = '<div role="status" style="grid-column:1/-1;text-align:center;padding:36px 12px;opacity:.7;">订阅近况暂时加载失败</div>';
          loadMoreButton.style.display = '';
        })
        .finally(() => {
          loading = false; loadMoreButton.disabled = false;
          loadMoreButton.textContent = failed ? '重试' : '显示更多';
          root.removeAttribute('aria-busy');
        });
    }
    if (!hasCache) load();
    loadMoreButton.addEventListener('click', () => failed ? load() : renderNextPage());
  }

  document.addEventListener('DOMContentLoaded', initFriendCircle);
  document.addEventListener('pjax:complete', initFriendCircle);
  if (document.readyState !== 'loading') initFriendCircle();
})();
