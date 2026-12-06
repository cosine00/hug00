/* ==========================================================================
   Cue Studio · AI 录音（Beta 里的一个模块）
   ─────────────────────────────────────────────────────────────────────────
   这个文件只管一件事：把 MyCue 进来的录音摆在人面前，让人看得清、改得动。
   AI 优化和总结是后面阶段的事，这里不预留半成品按钮 —— 看见按钮点不动，
   比没有按钮更让人困惑。

   和主脚本的关系
   ─────────────
   Beta 的主体是一个 IIFE，csrf、登录态、请求封装都在闭包里。这里不去复制一份
   （复制出来的那份迟早和主脚本对不上），而是通过 window.BetaBridge 拿它已经
   稳定的几个入口：api()、openSheet()/closeSheet()、当前登录态。

   数据量假设
   ─────────
   这是个人自用的资料库，一次几十上百条，全量重绘完全够用，也省掉一堆
   「局部更新漏了哪个节点」的 bug。列表分页只为了别一次拉太多。

   版本号
   ──────
   脚本和样式都带 ?v=。Service Worker 对 /beta/* 是缓存优先，
   不换版本号改了也看不到新版。
   ========================================================================== */

(function () {
  'use strict';

  var bridge = window.BetaBridge;
  var API_PATH = '/api/cue';

  /* --------------------------------- 状态 --------------------------------- */

  var state = {
    view: 'list', // list | detail | devices
    items: [],
    total: 0,
    hasMore: false,
    q: '',
    loading: false,
    error: '',
    needAuth: false,
    detail: null, // 录音详情（含版本列表）
    detailTranscript: null, // 当前展示的那一版全文
    activeVersionId: '',
    devices: [],
    newToken: '', // 刚生成的令牌明文，只在这一次渲染里出现
    latestAt: 0 // 最近一条录音的时间，首页那行小字用
  };

  var root = null;
  var searchTimer = 0;

  function $(id) {
    return document.getElementById(id);
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /* ------------------------------- 小工具 --------------------------------- */

  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }

  function fmtDate(seconds) {
    if (!seconds) return '';
    var d = new Date(Number(seconds) * 1000);
    if (isNaN(d.getTime())) return '';
    var now = new Date();
    var sameYear = d.getFullYear() === now.getFullYear();
    var clock = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    if (sameYear) return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + clock;
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + clock;
  }

  function fmtDuration(ms) {
    var total = Math.round(Number(ms) / 1000);
    if (!total || total < 0) return '';
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    if (h) return h + ' 小时 ' + (m ? m + ' 分' : '');
    if (m) return m + ' 分 ' + (s ? s + ' 秒' : '');
    return s + ' 秒';
  }

  function fmtCount(n) {
    var value = Number(n) || 0;
    return value.toLocaleString('zh-CN');
  }

  function toast(message, kind) {
    if (bridge && typeof bridge.toast === 'function') bridge.toast(message, kind || 'ok');
  }

  /* -------------------------------- 请求 ---------------------------------- */

  function api(path, options) {
    if (!bridge || typeof bridge.api !== 'function') {
      return Promise.reject(new Error('页面还没准备好，刷新一下再试'));
    }
    return bridge.api(API_PATH + path, options);
  }

  function isAuthError(error) {
    return error && (error.status === 401 || error.code === 'unauthorized');
  }

  /**
   * 统一的失败落地：401 单独处理成「去登录」，别把整页刷成一串红字。
   * 其他错误只给一句人话，够定位就行 —— 这是自用工具，不是给用户排障的。
   */
  function handleError(error) {
    if (isAuthError(error)) {
      state.needAuth = true;
      state.error = '';
      return;
    }
    state.error = (error && error.message) || '出了点问题，稍后再试';
  }

  function signedIn() {
    return Boolean(bridge && bridge.isAuthed && bridge.isAuthed());
  }

  /* -------------------------------- 渲染 ---------------------------------- */

  function render() {
    if (!root) return;
    if (!signedIn()) {
      state.needAuth = true;
    }
    if (state.needAuth) {
      root.innerHTML = lockedHtml();
      bindLocked();
      return;
    }
    if (state.view === 'detail') {
      root.innerHTML = detailHtml();
      bindDetail();
      return;
    }
    if (state.view === 'devices') {
      root.innerHTML = devicesHtml();
      bindDevices();
      return;
    }
    root.innerHTML = listHtml();
    bindList();
  }

  /* ------------------------------- 未登录态 -------------------------------- */

  function lockedHtml() {
    return (
      '<div class="cue-locked">' +
      '<p>AI 录音里是会议、财务和客户信息，<br>要先登录才能看。</p>' +
      '<button type="button" class="btn btn-primary" id="cueGoLogin">去登录</button>' +
      '</div>'
    );
  }

  function bindLocked() {
    var btn = $('cueGoLogin');
    if (btn) {
      btn.addEventListener('click', function () {
        if (bridge) bridge.openSheet('sheetLogin');
      });
    }
  }

  /* -------------------------------- 列表页 --------------------------------- */

  function itemHtml(item) {
    var bits = [];
    var when = fmtDate(item.recordedAt || item.createdAt);
    if (when) bits.push(when);
    var dur = fmtDuration(item.durationMs);
    if (dur) bits.push(dur);
    bits.push(fmtCount(item.charCount) + ' 字');
    if (item.versions > 1) bits.push(item.versions + ' 个版本');

    var dot = Number(item.charCount) > 0 ? ' is-ready' : ' is-empty';
    return (
      '<button type="button" class="cue-item" data-open="' + esc(item.id) + '">' +
        '<span class="cue-item-title">' +
          '<span class="cue-dot' + dot + '"></span>' +
          '<span>' + esc(item.title || '未命名录音') + '</span>' +
        '</span>' +
        '<span class="cue-item-meta">' + esc(bits.join(' · ')) + '</span>' +
      '</button>'
    );
  }

  function listBodyHtml() {
    if (state.loading && !state.items.length) {
      return '<div class="cue-loading">正在读取…</div>';
    }
    if (state.error) {
      return '<div class="cue-empty"><b>没读出来</b>' + esc(state.error) + '</div>';
    }
    if (!state.items.length) {
      return (
        '<div class="cue-empty">' +
        '<b>' + (state.q ? '没有匹配的录音' : '还没有录音进来') + '</b>' +
        (state.q
          ? '换个词试试，或者清空搜索框看全部。'
          : 'MyCue 录完音、转好文字之后，用分享菜单发过来就行：' +
            '<ol class="cue-steps">' +
            '<li>MyCue 录音详情 → 分享 → 选「文本 / TXT」</li>' +
            '<li>在分享面板里点「快捷指令」→「MyCue 导入」</li>' +
            '<li>回到这里刷新，文稿就在了</li>' +
            '</ol>' +
            '<button type="button" class="btn btn-ghost" id="cueEmptyDevices">先备好导入令牌</button>') +
        '</div>'
      );
    }

    var html = state.items.map(itemHtml).join('');
    if (state.hasMore) {
      html += '<button type="button" class="cue-more" id="cueMore">加载更多</button>';
    }
    return html;
  }

  function listHtml() {
    return (
      '<div class="cue-tools">' +
        '<div class="cue-search">' +
          '<input id="cueSearch" type="search" placeholder="搜标题或文件名" value="' + esc(state.q) + '" enterkeyhint="search">' +
        '</div>' +
        '<button type="button" class="cue-mini" id="cueDevices">导入令牌</button>' +
      '</div>' +
      '<div class="cue-list" id="cueList">' + listBodyHtml() + '</div>'
    );
  }

  /** 只刷列表，不重建搜索框 —— 否则每敲一个字都丢焦点。 */
  function renderListBody() {
    var box = $('cueList');
    if (!box) return;
    box.innerHTML = listBodyHtml();
    bindListBody();
  }

  function bindListBody() {
    var more = $('cueMore');
    if (more) {
      more.addEventListener('click', function () {
        loadList(false);
      });
    }
    var devices = $('cueEmptyDevices');
    if (devices) {
      devices.addEventListener('click', function () {
        openDevices();
      });
    }
    var list = $('cueList');
    if (!list) return;
    list.addEventListener('click', function (event) {
      var row = event.target.closest('[data-open]');
      if (row) openDetail(row.getAttribute('data-open'));
    });
  }

  function bindList() {
    bindListBody();

    var search = $('cueSearch');
    if (search) {
      // 输入防抖：手机上逐字发请求既慢又费流量
      search.addEventListener('input', function () {
        state.q = search.value.trim();
        clearTimeout(searchTimer);
        searchTimer = setTimeout(function () {
          loadList(true);
        }, 320);
      });
      search.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          clearTimeout(searchTimer);
          state.q = search.value.trim();
          loadList(true);
        }
      });
    }

    var devices = $('cueDevices');
    if (devices) {
      devices.addEventListener('click', function () {
        openDevices();
      });
    }
  }

  /* -------------------------------- 详情页 --------------------------------- */

  function detailHtml() {
    var rec = state.detail;
    if (!rec) return '<div class="cue-loading">正在打开…</div>';

    var meta = [];
    var when = fmtDate(rec.recordedAt || rec.createdAt);
    if (when) meta.push(when);
    var dur = fmtDuration(rec.durationMs);
    if (dur) meta.push(dur);
    // 草稿转过来的说「来自 Beta 草稿」，比显示 source_app 里的 beta-draft 好懂
    if (rec.sourceDraftId) meta.push('来自 Beta 草稿');
    else if (rec.sourceApp) meta.push(rec.sourceApp);
    if (rec.sourceFilename) meta.push(rec.sourceFilename);

    var versions = (rec.versions || []).map(function (v) {
      var on = v.id === state.activeVersionId ? ' on' : '';
      var label = 'v' + v.versionNo + (v.versionType === 'original' ? ' 原文' : '');
      return '<button type="button" class="cue-ver' + on + '" data-ver="' + esc(v.id) + '">' + esc(label) + '</button>';
    }).join('');

    var text = state.detailTranscript
      ? '<div class="cue-text">' + esc(state.detailTranscript.content) + '</div>'
      : '<div class="cue-loading">正在取全文…</div>';

    return (
      '<button type="button" class="cue-back" id="cueBack">‹ 全部录音</button>' +
      '<h3 class="cue-detail-title">' + esc(rec.title || '未命名录音') + '</h3>' +
      '<div class="cue-detail-meta">' + esc(meta.filter(Boolean).join(' · ')) + '</div>' +
      '<div class="cue-section-h"><span>文稿版本</span>' +
        '<span class="cue-count">' + fmtCount(rec.charCount) + ' 字</span></div>' +
      '<div class="cue-versions">' + versions + '</div>' +
      '<div class="cue-section-h"><span>正文</span>' +
        '<span class="cue-count">原始转写，未被改动</span></div>' +
      text +
      '<div class="cue-actions">' +
        '<button type="button" class="btn btn-ghost" id="cueCopy">复制全文</button>' +
        '<button type="button" class="btn btn-ghost" id="cueRename">改标题</button>' +
        '<button type="button" class="btn btn-ghost is-danger" id="cueDelete">删除</button>' +
      '</div>'
    );
  }

  function bindDetail() {
    var back = $('cueBack');
    if (back) {
      back.addEventListener('click', function () {
        state.view = 'list';
        state.detail = null;
        state.detailTranscript = null;
        render();
        // 回来时顺手续一下列表：可能在详情里删过东西
        loadList(true);
      });
    }

    var vers = root.querySelectorAll('[data-ver]');
    Array.prototype.forEach.call(vers, function (btn) {
      btn.addEventListener('click', function () {
        loadTranscript(btn.getAttribute('data-ver'));
      });
    });

    var copy = $('cueCopy');
    if (copy) {
      copy.addEventListener('click', function () {
        if (!state.detailTranscript) return;
        copyText(state.detailTranscript.content).then(function (ok) {
          toast(ok ? '全文已复制' : '复制没成功，长按正文手动选吧', ok ? 'ok' : 'error');
        });
      });
    }

    var rename = $('cueRename');
    if (rename) {
      rename.addEventListener('click', function () {
        var rec = state.detail;
        if (!rec) return;
        var next = window.prompt('改个标题', rec.title || '');
        if (next === null) return;
        var title = next.trim();
        if (!title) {
          toast('标题不能为空', 'error');
          return;
        }
        api('/recordings/' + encodeURIComponent(rec.id), {
          method: 'PATCH',
          body: { title: title }
        })
          .then(function (data) {
            rec.title = (data.recording && data.recording.title) || title;
            render();
            toast('改好了', 'ok');
          })
          .catch(function (error) {
            toast((error && error.message) || '改名失败', 'error');
          });
      });
    }

    var del = $('cueDelete');
    if (del) {
      del.addEventListener('click', function () {
        var rec = state.detail;
        if (!rec) return;
        if (!window.confirm('删掉《' + (rec.title || '未命名录音') + '》？\n删了之后就看不到了。')) return;
        del.disabled = true;
        api('/recordings/' + encodeURIComponent(rec.id), { method: 'DELETE' })
          .then(function () {
            state.view = 'list';
            state.detail = null;
            state.detailTranscript = null;
            render();
            loadList(true);
            toast('已删除', 'ok');
          })
          .catch(function (error) {
            del.disabled = false;
            toast((error && error.message) || '删除失败', 'error');
          });
      });
    }
  }

  /* ------------------------------ 设备令牌页 ------------------------------- */

  function devicesHtml() {
    if (state.newToken) {
      return (
        '<button type="button" class="cue-back" id="cueDevBack">‹ 全部录音</button>' +
        '<div class="cue-section-h"><span>新的导入令牌</span></div>' +
        '<div class="cue-token-new">' +
          '<div class="cue-token-note">这一串只显示这一次，关掉就取不回来了。现在贴进快捷指令里。</div>' +
          '<code class="cue-token" id="cueTokenText">' + esc(state.newToken) + '</code>' +
          '<div class="cue-token-btns">' +
            '<button type="button" class="btn btn-primary" id="cueTokenCopy">复制令牌</button>' +
            '<button type="button" class="btn btn-ghost" id="cueTokenDone">我已经存好了</button>' +
          '</div>' +
        '</div>' +
        '<div class="cue-hint">' +
          '在 iPhone 的「快捷指令」里新建一个：<br>' +
          '① 接收「文本」输入 → ② 获取 URL 内容：POST 到 ' +
          '<code>https://comments.hux.ink/api/cue/imports/text</code> → ' +
          '③ 请求头加 Authorization: Bearer 这串令牌 → ' +
          '④ 请求体 JSON：{"transcriptText": 输入的文本}。' +
        '</div>' +
        devicesListHtml()
      );
    }

    return (
      '<button type="button" class="cue-back" id="cueDevBack">‹ 全部录音</button>' +
      '<div class="cue-section-h"><span>导入令牌</span>' +
        '<span class="cue-count">' + state.devices.length + ' 台设备</span></div>' +
      '<div class="cue-token-form">' +
        '<input id="cueDevName" type="text" maxlength="40" placeholder="设备名，例如 iPhone 15" enterkeyhint="done">' +
        '<button type="button" class="cue-mini" id="cueDevCreate">生成</button>' +
      '</div>' +
      '<div class="cue-hint">快捷指令用这串令牌调导入接口。它只能导入录音，' +
        '拿不到评论管理、发文章这些权限；不想用了随时撤销。</div>' +
      devicesListHtml()
    );
  }

  function devicesListHtml() {
    if (!state.devices.length) {
      return '<div class="cue-empty">还没有设备。生成一枚令牌，贴进 iPhone 的快捷指令。</div>';
    }
    return state.devices.map(function (dev) {
      var revoked = Boolean(dev.revokedAt);
      var bits = ['建于 ' + fmtDate(dev.createdAt)];
      if (dev.lastUsedAt) bits.push('最近 ' + fmtDate(dev.lastUsedAt));
      else if (!revoked) bits.push('还没用过');
      if (revoked) bits.push('已撤销');

      return (
        '<div class="cue-dev' + (revoked ? ' is-revoked' : '') + '">' +
          '<div class="cue-dev-main">' +
            '<div class="cue-dev-name">' + esc(dev.deviceName || '未命名设备') + '</div>' +
            '<div class="cue-dev-meta">' + esc(bits.join(' · ')) + '</div>' +
          '</div>' +
          (revoked
            ? ''
            : '<button type="button" class="cue-revoke" data-revoke="' + esc(dev.id) + '">撤销</button>') +
        '</div>'
      );
    }).join('');
  }

  function bindDevices() {
    var back = $('cueDevBack');
    if (back) {
      back.addEventListener('click', function () {
        state.view = 'list';
        state.newToken = '';
        render();
        loadList(true);
      });
    }

    if (state.newToken) {
      var copyBtn = $('cueTokenCopy');
      if (copyBtn) {
        copyBtn.addEventListener('click', function () {
          copyText(state.newToken).then(function (ok) {
            toast(ok ? '令牌已复制' : '复制没成功，长按选中吧', ok ? 'ok' : 'error');
          });
        });
      }
      var done = $('cueTokenDone');
      if (done) {
        done.addEventListener('click', function () {
          state.newToken = '';
          openDevices();
        });
      }
      return;
    }

    var create = $('cueDevCreate');
    if (create) {
      create.addEventListener('click', function () {
        var input = $('cueDevName');
        var name = (input && input.value || '').trim();
        create.disabled = true;
        api('/import-tokens', { method: 'POST', body: { deviceName: name } })
          .then(function (data) {
            state.newToken = data.token;
            render();
          })
          .catch(function (error) {
            create.disabled = false;
            toast((error && error.message) || '生成失败', 'error');
          });
      });
    }

    var revokes = root.querySelectorAll('[data-revoke]');
    Array.prototype.forEach.call(revokes, function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-revoke');
        if (!window.confirm('撤销之后，这台设备就导不进来了。要继续吗？')) return;
        btn.disabled = true;
        api('/import-tokens/' + encodeURIComponent(id), { method: 'DELETE' })
          .then(function () {
            toast('已撤销', 'ok');
            return loadDevices();
          })
          .catch(function (error) {
            btn.disabled = false;
            toast((error && error.message) || '撤销失败', 'error');
          });
      });
    });
  }

  /* -------------------------------- 数据流 --------------------------------- */

  function loadList(reset) {
    if (!signedIn()) {
      state.needAuth = true;
      render();
      return Promise.resolve();
    }
    state.loading = true;
    if (reset) {
      state.items = [];
      state.total = 0;
      state.hasMore = false;
      if (!root || state.view !== 'list') return Promise.resolve();
      renderListBody();
    } else {
      renderListBody();
    }

    var offset = reset ? 0 : state.items.length;
    var query = state.q ? '&q=' + encodeURIComponent(state.q) : '';
    return api('/recordings?limit=30&offset=' + offset + query)
      .then(function (data) {
        state.loading = false;
        state.needAuth = false;
        state.error = '';
        state.items = reset ? data.items || [] : state.items.concat(data.items || []);
        state.total = data.total || 0;
        state.hasMore = Boolean(data.hasMore);
        if (state.items.length) {
          state.latestAt = state.items[0].recordedAt || state.items[0].createdAt;
        }
        renderListBody();
        syncMenuSub();
      })
      .catch(function (error) {
        state.loading = false;
        handleError(error);
        if (state.view === 'list') renderListBody();
      });
  }

  function openDetail(id) {
    state.view = 'detail';
    state.detail = null;
    state.detailTranscript = null;
    state.activeVersionId = '';
    render();

    api('/recordings/' + encodeURIComponent(id))
      .then(function (data) {
        state.detail = {
          id: data.recording.id,
          title: data.recording.title,
          charCount: data.recording.charCount,
          recordedAt: data.recording.recordedAt,
          durationMs: data.recording.durationMs,
          createdAt: data.recording.createdAt,
          sourceApp: data.recording.sourceApp,
          sourceFilename: data.recording.sourceFilename,
          sourceDraftId: data.recording.sourceDraftId || '',
          versions: data.versions || []
        };
        state.activeVersionId = data.currentVersionId || '';
        render();
        if (state.activeVersionId) loadTranscript(state.activeVersionId);
      })
      .catch(function (error) {
        state.view = 'list';
        handleError(error);
        render();
      });
  }

  function loadTranscript(versionId) {
    state.activeVersionId = versionId;
    state.detailTranscript = null;
    render();
    api('/transcripts/' + encodeURIComponent(versionId))
      .then(function (data) {
        // 用户可能在等的时候又点回列表了，别把详情写回去
        if (state.view !== 'detail') return;
        state.detailTranscript = data.transcript;
        render();
      })
      .catch(function (error) {
        handleError(error);
        toast((error && error.message) || '取全文失败', 'error');
      });
  }

  function loadDevices() {
    return api('/import-tokens')
      .then(function (data) {
        state.devices = data.items || [];
        if (state.view === 'devices') render();
      })
      .catch(function (error) {
        handleError(error);
      });
  }

  function openDevices() {
    state.view = 'devices';
    state.newToken = '';
    render();
    return loadDevices();
  }

  /* -------------------------------- 复制 ---------------------------------- */

  function copyText(text) {
    var value = String(text || '');
    if (!value) return Promise.resolve(false);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard
        .writeText(value)
        .then(function () { return true; })
        .catch(function () { return legacyCopy(value); });
    }
    return Promise.resolve(legacyCopy(value));
  }

  /** iOS 上 clipboard API 时灵时不灵，兜一条老路。 */
  function legacyCopy(value) {
    try {
      var area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      area.setSelectionRange(0, value.length);
      var ok = document.execCommand('copy');
      document.body.removeChild(area);
      return ok;
    } catch (error) {
      return false;
    }
  }

  /* ------------------------------ 首页那一行 ------------------------------- */

  /** 首页菜单里「AI 录音」下面那行小字：有录音就报条数，没登录就说没登录。 */
  function syncMenuSub() {
    var sub = $('hpCueSub');
    var badge = $('hpCueNum');
    if (!sub) return;
    if (!signedIn()) {
      sub.textContent = '草稿转过来，或 MyCue 导入';
      if (badge) badge.textContent = '';
      return;
    }
    if (state.error) {
      sub.textContent = '暂时读不到，点进去重试';
      return;
    }
    if (!state.total) {
      sub.textContent = '还没有录音进来';
      if (badge) badge.textContent = '';
      return;
    }
    sub.textContent = state.latestAt ? '最近一条 ' + fmtDate(state.latestAt) : '点进去看全部';
    if (badge) badge.textContent = String(state.total);
  }

  /**
   * 首页那行小字专用：只拉一条，拿总数和最新时间。
   * 不在启动时拉全量列表 —— 首页可能根本不点进 Cue，没必要为一行字多跑一趟。
   */
  function loadMenuSummary() {
    api('/recordings?limit=1')
      .then(function (data) {
        state.total = data.total || 0;
        var first = (data.items || [])[0];
        state.latestAt = first ? first.recordedAt || first.createdAt : 0;
        syncMenuSub();
      })
      .catch(function () {
        /* 首页那行字读不到就算了，不弹任何东西 */
      });
  }

  /* -------------------------------- 对外接口 -------------------------------- */

  var CueStudio = {
    open: function () {
      if (!root) root = $('cueBody');
      // 每次进来都回到列表并重拉一次：手机上很可能刚刚才导入过一条
      state.view = 'list';
      state.detail = null;
      state.detailTranscript = null;
      state.newToken = '';
      state.error = '';

      /**
       * 本地记着的登录态只算「上次的印象」，不是事实 —— 会话可能已经在别处被撤销。
       * 记忆说已登录就直接开干（真失效了会在请求里 401，到时候再翻成登录卡片）；
       * 记忆说没登录则先问一次服务端，免得明明登录着却给人看登录提示。
       */
      var ready = signedIn()
        ? Promise.resolve(true)
        : (bridge && typeof bridge.refreshAuth === 'function'
          ? bridge.refreshAuth()
          : Promise.resolve(false));

      state.needAuth = false;
      root.innerHTML = '<div class="cue-loading">正在确认登录状态…</div>';

      ready
        .then(function (authed) {
          if (!authed) {
            state.needAuth = true;
            render();
            return;
          }
          state.needAuth = false;
          render();
          loadList(true);
        })
        .catch(function () {
          state.needAuth = true;
          render();
        });
    },

    /**
     * 从草稿转过来之后直接落到那条录音的详情。
     *
     * 不调 open()：那个入口会把视图重置成列表再拉一遍，人还得自己找刚才那条。
     * 登录态万一在别处失效了，这里也先问一次服务端，别把详情接口的 401 直接糊给人。
     */
    openAt: function (recordingId) {
      var target = String(recordingId || '');
      if (!root) root = $('cueBody');
      state.newToken = '';
      state.error = '';

      if (!target) { CueStudio.open(); return; }

      if (!signedIn() && bridge && typeof bridge.refreshAuth === 'function') {
        state.needAuth = false;
        root.innerHTML = '<div class="cue-loading">正在确认登录状态…</div>';
        bridge.refreshAuth()
          .then(function (authed) {
            if (!authed) { state.needAuth = true; render(); return; }
            state.needAuth = false;
            openDetail(target);
          })
          .catch(function () { state.needAuth = true; render(); });
        return;
      }

      state.needAuth = false;
      openDetail(target);
    },

    /**
     * Beta 主脚本在登录态变化时调这里。
     * 未登录 → 登录成功之后自动接着加载，人不用退出去重进一遍。
     */
    onAuthChange: function (authed) {
      if (!root) return;
      if (authed) {
        state.needAuth = false;
        if (state.view === 'list') loadList(true);
        else if (state.view === 'devices') loadDevices();
        else render();
        return;
      }
      // 退出登录：立刻把内容抹掉，别让面板里还挂着刚才那批录音
      state.needAuth = true;
      state.items = [];
      state.detail = null;
      state.detailTranscript = null;
      render();
      syncMenuSub();
    }
  };

  window.CueStudio = CueStudio;

  /* --------------------------------- 启动 --------------------------------- */

  function boot() {
    root = $('cueBody');
    if (!root) return;
    // 只把首页那行小字更新一下；全量列表等真的点进面板再拉
    if (signedIn()) loadMenuSummary();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
