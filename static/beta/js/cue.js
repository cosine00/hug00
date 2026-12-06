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
    view: 'list', // list | detail
    items: [],
    total: 0,
    hasMore: false,
    q: '',
    loading: false,
    error: '',
    needAuth: false,
    detail: null, // 录音详情（含版本列表）
    transcript: null, // 正在看的那一版全文
    viewVersionId: '', // 正在看的是哪一版（纯前端游标，和库里的 active 不是一回事）
    activeVersionId: '', // 服务端 active_transcript_id →「当前工作版本」
    confirmedVersionId: '', // 已确认的正式文稿（is_confirmed=1）
    editing: null, // { parentId, text, note } 编辑态
    run: null, // 这篇录音最近一次 AI 优化任务
    runChunks: [], // 分片状态（只用来数失败段，不逐段展示）
    runId: '', // 正在驱动的任务 id；清空即可停掉驱动循环
    runError: '', // 一次失败的人话说明，不落库
    showDiff: false, // 正文字段是否切成「对比原文」视图
    diffBase: null, // 原始转写（对比基准），取到一次就缓存
    diffOps: null, // 当前对比结果
    diffSummary: null,
    highlight: '', // 待确认片段，渲染时在正文里标出来
    summary: null, // 这篇录音最新一份成功的总结（含 Markdown + 结构化）
    summaries: [], // 总结历史（新的在前，失败的也在）
    summaryLoading: false, // 正在读总结历史
    summaryRunning: false, // 正在跑模型（前端只做展示，状态以服务端为准）
    summaryError: '', // 一次失败的人话说明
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

  var lastRenderKey = '';

  /**
   * 全量重绘。整块换 innerHTML 最简单，但会把人弹回顶部 ——
   * 优化每推进一段就重绘一次，正在读正文的人会被反复拉回开头。
   * 所以同一个「视图 + 录音 + 是否编辑」内保住滚动位置，换了视图才归零。
   */
  function render() {
    if (!root) return;
    if (!signedIn()) {
      state.needAuth = true;
    }
    var key = state.view + ':' + (state.detail ? state.detail.id : '') + (state.editing ? ':edit' : '');
    var keepTop = key === lastRenderKey ? root.scrollTop : 0;

    if (state.needAuth) {
      root.innerHTML = lockedHtml();
      bindLocked();
    } else if (state.view === 'detail') {
      root.innerHTML = detailHtml();
      bindDetail();
    } else {
      root.innerHTML = listHtml();
      bindList();
    }

    root.scrollTop = keepTop;
    lastRenderKey = key;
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
          : '在 Beta 首页打开「草稿」，挑一条 → 点右上角菜单 →「转为 AI 录音文稿」。' +
            '正文会原样搬过来，再交给 AI 整理。') +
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
  }

  /* -------------------------------- 详情页 --------------------------------- */

  var VERSION_LABEL = { original: '原文', optimized: 'AI 优化', manual: '人工' };

  function versionLabel(v) {
    return 'v' + v.versionNo + ' ' + (VERSION_LABEL[v.versionType] || v.versionType || '');
  }

  /**
   * 版本条上的三种状态各用一个符号，不再用颜色区分 —— 深色模式和色弱都得看得出来：
   *   ✓ 已确认的正式文稿
   *   ● 当前工作版本（服务端 active_transcript_id）
   *   无 普通历史版本
   */
  function versionChipHtml(v) {
    var cls = 'cue-ver';
    if (v.id === state.viewVersionId) cls += ' on';
    if (v.isConfirmed) cls += ' is-confirmed';
    if (v.isActive) cls += ' is-current';
    var mark = v.isConfirmed ? '✓ ' : v.isActive ? '● ' : '';
    var title = [];
    if (v.isActive) title.push('当前工作版本');
    if (v.isConfirmed) title.push('已确认的正式文稿');
    return (
      '<button type="button" class="' + cls + '" data-ver="' + esc(v.id) + '"' +
      (title.length ? ' title="' + esc(title.join(' · ')) + '"' : '') + '>' +
      esc(mark + versionLabel(v)) +
      '</button>'
    );
  }

  /**
   * 「当前工作版本」和「正式文稿」分开说清楚。
   * 这是这一版最容易出错的地方：另存新版本会把 active 挪走，但上一份的确认还在，
   * 界面上如果只显示一个「当前版本」，人就会以为自己刚存的草稿已经是正式稿了。
   */
  function versionStateHtml() {
    var versions = (state.detail && state.detail.versions) || [];
    var active = null;
    var confirmed = null;
    versions.forEach(function (v) {
      if (v.isActive) active = v;
      if (v.isConfirmed) confirmed = v;
    });

    var rows = [];
    if (active) {
      rows.push(
        '<span class="cue-vs-k">当前工作版本</span>' +
        '<span class="cue-vs-v">v' + active.versionNo + ' ' + esc(VERSION_LABEL[active.versionType] || '') + '</span>'
      );
    }
    if (confirmed) {
      var same = Boolean(active && active.id === confirmed.id);
      rows.push(
        '<span class="cue-vs-k is-ok">正式文稿</span>' +
        '<span class="cue-vs-v">v' + confirmed.versionNo +
          (same
            ? '，已确认'
            : '，仍是已确认的那一版；确认 v' + (active ? active.versionNo : '新版本') + ' 之后才会换') +
        '</span>'
      );
    } else {
      rows.push(
        '<span class="cue-vs-k is-warn">正式文稿</span>' +
        '<span class="cue-vs-v">还没有确认。确认一版之后才会进 AI 总结。</span>'
      );
    }

    return '<div class="cue-vs">' + rows.map(function (row) {
      return '<div class="cue-vs-line">' + row + '</div>';
    }).join('') + '</div>';
  }

  function findVersion(id) {
    var versions = (state.detail && state.detail.versions) || [];
    for (var i = 0; i < versions.length; i += 1) {
      if (versions[i].id === id) return versions[i];
    }
    return null;
  }

  function editorHtml() {
    var e = state.editing;
    var parent = findVersion(e.parentId);
    var parentText = parent ? '基于 v' + parent.versionNo + ' ' + (VERSION_LABEL[parent.versionType] || '') : '基于上一版';
    return (
      '<div class="cue-editor">' +
        '<div class="cue-editor-h">' + esc(parentText) + ' 另存为新版本</div>' +
        '<div class="cue-hint">原文和已有各版都不会被改动。保存后这一版成为「当前工作版本」，' +
          '要成为正式文稿还得单独点一次「确认」。</div>' +
        '<textarea id="cueEditText" class="cue-edit-text" spellcheck="false">' + esc(e.text) + '</textarea>' +
        '<input id="cueEditNote" class="cue-edit-note" type="text" maxlength="120" placeholder="这一版改了什么（选填）" value="' + esc(e.note || '') + '">' +
        '<div class="cue-editor-btns">' +
          '<button type="button" class="btn btn-primary" id="cueEditSave">保存为新版本</button>' +
          '<button type="button" class="btn btn-ghost" id="cueEditCancel">取消</button>' +
        '</div>' +
        '<div class="cue-hint" id="cueEditCount">' + fmtCount(String(e.text || '').length) + ' 字</div>' +
      '</div>'
    );
  }

  function detailActionsHtml(t) {
    if (!t) return '';
    var isOriginal = t.versionType === 'original';
    // 任务在跑或卡在质检上时不给「AI 优化」入口：
    // 后端会复用那条任务并回 409，点下去只会弹一句错误 —— 动作已经在面板里了
    var runStatus = state.run && state.run.status;
    var busy = runStatus === 'running' || runStatus === 'blocked';
    var btns = [];
    // 优化从「正在看的这一版」出发；原文只读，但可以拿它再跑一次 AI
    if (!busy) btns.push('<button type="button" class="btn btn-ghost" id="cueOptimize">AI 优化</button>');
    // v1 原文没有编辑入口：原文只读，这条从界面上就堵死，不留「点一下试试」
    if (!isOriginal) {
      btns.push('<button type="button" class="btn btn-ghost" id="cueEdit">编辑这一版</button>');
      btns.push('<button type="button" class="btn btn-ghost" id="cueDiff">' +
        (state.showDiff ? '看正文' : '对比原文') + '</button>');
    }
    if (t.isConfirmed) {
      btns.push('<button type="button" class="btn btn-ghost" id="cueConfirm" disabled>已确认为正式文稿</button>');
    } else {
      // 任务卡住时把「确认」降成次要按钮：此刻该做的是重试那一段，
      // 而不是被一个高亮按钮推着去确认还没整理的转写。
      btns.push('<button type="button" class="btn ' + (busy ? 'btn-ghost' : 'btn-primary') + '" id="cueConfirm">确认这一版</button>');
    }
    return '<div class="cue-actions cue-actions-main">' + btns.join('') + '</div>';
  }

  /* ------------------------------- AI 优化 -------------------------------- */

  /** 一段按 6000 字切 —— 和后端 chunk.js 的上限对齐，只用于「大概几段」的提示。 */
  var CHUNK_HINT_CHARS = 6000;

  function applyRun(data) {
    if (!data) return;
    if (data.run !== undefined) state.run = data.run;
    if (data.chunks) state.runChunks = data.chunks;
  }

  function blockedReason() {
    var bad = (state.runChunks || []).filter(function (chunk) {
      return chunk.status === 'rejected';
    });
    if (!bad.length) return '';
    var first = bad[0];
    return '第 ' + (Number(first.index) + 1) + ' 段没过质检：' + (first.error || '内容不合格');
  }

  /**
   * 进度面板。状态全部来自服务端返回的 run，本地只记「是不是我在驱动这一趟」——
   * 不在本地攒「跑到第几段」，否则刷新一次就会和库里对不上。
   */
  function runPanelHtml() {
    var run = state.run;
    if (!run || run.status === 'done') return '';

    var total = Number(run.totalChunks || 0);
    var done = Number(run.doneChunks || 0);
    var pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
    var driving = run.status === 'running' && state.runId === run.id;

    var head = '';
    var note = '';
    var btns = [];

    if (run.status === 'running') {
      head = (driving ? '正在优化' : '上次停在这里') + ' · ' + done + ' / ' + total + ' 段';
      note = driving
        ? '每段单独请求、单独保存；中途断了可以接着跑，已完成的段不会重来。'
        : '任务还没跑完。点「继续」接着处理剩下的段落，或者取消它。';
      btns.push('<button type="button" class="cue-mini" id="cueRunGo"' + (driving ? ' disabled' : '') + '>' +
        (driving ? '正在跑…' : '继续') + '</button>');
      btns.push('<button type="button" class="cue-mini" id="cueRunCancel">取消</button>');
    } else if (run.status === 'blocked') {
      head = '有段落需要你决定';
      note = (state.runError || blockedReason() || '有一段没通过质检，自动重试也没成功。') +
        ' 已经跑完的段落都留着，重试只补这一段。';
      btns.push('<button type="button" class="cue-mini" id="cueRunRetry">重试这一段</button>');
      btns.push('<button type="button" class="cue-mini" id="cueRunCancel">取消</button>');
    } else if (run.status === 'failed') {
      head = '优化没能完成';
      note = (state.runError || run.error || '上游出错了。') + ' 没有生成新版本。';
      btns.push('<button type="button" class="cue-mini" id="cueRunRestart">重新开始</button>');
    } else if (run.status === 'cancelled') {
      head = '上次优化已取消';
      note = '没有生成新版本。已跑完的段落留在任务记录里，不会被拼成稿。';
      btns.push('<button type="button" class="cue-mini" id="cueRunRestart">重新开始</button>');
    }

    return (
      '<div class="cue-run' + (run.status === 'running' ? ' is-running' : '') + '">' +
        '<div class="cue-run-h">' + esc(head) + '</div>' +
        '<div class="cue-run-bar"><i style="width:' + pct + '%"></i></div>' +
        '<div class="cue-run-note">' + esc(note) + '</div>' +
        (btns.length ? '<div class="cue-run-btns">' + btns.join('') + '</div>' : '') +
      '</div>'
    );
  }

  function optimizeEstimate(chars) {
    return Math.max(1, Math.ceil((Number(chars) || 0) / CHUNK_HINT_CHARS));
  }

  /** 开始（或重新开始）一次优化。源版本 = 当前正在看的那一版。 */
  function startOptimize() {
    var rec = state.detail;
    var t = state.transcript;
    if (!rec || !t) return;
    if (state.runId) return; // 已经在驱动一趟了，连点不叠请求

    var estimate = optimizeEstimate(t.charCount);
    var msg =
      '把 v' + t.versionNo + ' 交给 AI 整理？\n\n' +
      '约 ' + fmtCount(t.charCount) + ' 字，会切成 ' + estimate + ' 段逐段处理，每段单独保存。\n' +
      '原文不会被动，结果是一份新版本，要你确认才算正式稿。';
    if (!window.confirm(msg)) return;

    state.runError = '';
    api('/recordings/' + encodeURIComponent(rec.id) + '/optimize', {
      method: 'POST',
      body: { sourceVersionId: t.id }
    })
      .then(function (data) {
        applyRun(data);
        state.runId = data.run.id;
        render();
        return pumpRun(data.run.id);
      })
      .catch(function (error) {
        state.runId = '';
        state.runError = (error && error.message) || '没能开始优化';
        toast(state.runError, 'error');
        render();
      });
  }

  /**
   * 一段一段往前推。每步都是一次普通请求，回来就按服务端的状态刷新界面 ——
   * 所以「刷新页面 / 换个设备 / 中间断网」都不需要额外补偿逻辑。
   */
  function pumpRun(runId) {
    if (state.view !== 'detail' || state.runId !== runId) return Promise.resolve();

    return api('/runs/' + encodeURIComponent(runId) + '/step', { method: 'POST', body: {} })
      .then(function (data) {
        applyRun(data);
        if (data && data.failed && data.error) state.runError = data.error;
        if (state.view !== 'detail') {
          state.runId = '';
          return null;
        }
        render();

        var run = state.run;
        if (!run) {
          state.runId = '';
          return null;
        }
        if (run.status === 'running') return pumpRun(runId);

        state.runId = '';
        if (run.status === 'done') {
          state.runError = '';
          toast('优化完成', 'ok');
          return refreshDetail(state.detail.id, run.versionId);
        }
        if (run.status === 'blocked') {
          state.runError = blockedReason() || state.runError;
          render();
        }
        return null;
      })
      .catch(function (error) {
        state.runId = '';
        state.runError = (error && error.message) || '这一段没跑成';
        toast(state.runError, 'error');
        // 别让面板停在「正在优化」上：拉一次真实状态（可能是 failed / blocked）
        if (state.detail) return loadRunState(state.detail.id);
        render();
        return null;
      });
  }

  function cancelRun() {
    var run = state.run;
    if (!run) return;
    if (!window.confirm('取消这次优化？\n\n已经跑完的段落会留着记录，但不会拼成新版本。')) return;
    // 先摘掉驱动标记，正在飞的那一步回来后就地停止，不会继续发下一段
    state.runId = '';
    api('/runs/' + encodeURIComponent(run.id) + '/cancel', { method: 'POST', body: {} })
      .then(function (data) {
        applyRun(data);
        state.runError = '';
        toast('已取消', 'ok');
        render();
      })
      .catch(function (error) {
        toast((error && error.message) || '取消失败', 'error');
        render();
      });
  }

  function retryRun() {
    var run = state.run;
    if (!run || state.runId) return;
    state.runError = '';
    state.runId = run.id;
    render();
    api('/runs/' + encodeURIComponent(run.id) + '/step', { method: 'POST', body: { retry: true } })
      .then(function (data) {
        applyRun(data);
        if (data && data.failed && data.error) state.runError = data.error;
        render();
        if (state.run && state.run.status === 'running') return pumpRun(run.id);
        if (state.run && state.run.status === 'done') {
          toast('优化完成', 'ok');
          return refreshDetail(state.detail.id, state.run.versionId);
        }
        state.runId = '';
        render();
        return null;
      })
      .catch(function (error) {
        state.runId = '';
        state.runError = (error && error.message) || '重试失败';
        toast(state.runError, 'error');
        return loadRunState(state.detail.id);
      });
  }

  /** 打开详情时接上任务状态：跑一半、被拦下、失败、取消，都要看得出来。 */
  function loadRunState(recordingId) {
    return api('/recordings/' + encodeURIComponent(recordingId) + '/runs')
      .then(function (data) {
        if (state.view !== 'detail' || !state.detail || state.detail.id !== recordingId) return;
        applyRun({ run: data.run || null, chunks: data.chunks || [] });
        if (!state.run) state.runChunks = [];
        render();
      })
      .catch(function () {
        /* 任务状态读不到不影响看稿，静默即可 */
      });
  }

  /* ------------------------------- 总结（阶段 3） ------------------------------- */

  /** 正式文稿：总结的唯一允许来源。没有它就一个按钮都不给。 */
  function confirmedVersion() {
    var versions = (state.detail && state.detail.versions) || [];
    for (var i = 0; i < versions.length; i += 1) {
      if (versions[i].isConfirmed) return versions[i];
    }
    return null;
  }

  function loadSummaries(recordingId) {
    if (!recordingId) return Promise.resolve();
    return api('/recordings/' + encodeURIComponent(recordingId) + '/summaries')
      .then(function (data) {
        // 人可能已经切走，别把旧录音的总结写进当前详情
        if (!state.detail || state.detail.id !== recordingId) return;
        state.summaries = data.items || [];
        state.summary = data.latest || null;
        state.summaryRunning = state.summaries.some(function (item) {
          return item.status === 'running';
        });
        if (state.summaryRunning) state.summaryError = '';
        render();
      })
      .catch(function () {
        /* 总结读不到不影响看稿，静默即可 */
      });
  }

  /** 建一次总结，然后立刻推它跑一步。状态全部从服务端回读，前端只负责显示。 */
  function startSummary(force) {
    var rec = state.detail;
    if (!rec) return;
    if (!confirmedVersion()) {
      toast('先点「确认这一版」把稿子定下来，总结只从正式稿出发', 'error');
      return;
    }
    state.summaryRunning = true;
    state.summaryError = '';
    render();

    api('/recordings/' + encodeURIComponent(rec.id) + '/summary', {
      method: 'POST',
      body: force ? { force: true } : {}
    })
      .then(function (data) {
        return runSummaryStep(data.summary && data.summary.id, data.summary);
      })
      .catch(function (error) {
        state.summaryRunning = false;
        state.summaryError = (error && error.message) || '没能建起这次总结';
        render();
      });
  }

  function runSummaryStep(summaryId, pending) {
    if (!summaryId) {
      state.summaryRunning = false;
      state.summaryError = '服务端没返回总结 id';
      render();
      return Promise.resolve();
    }
    if (pending) {
      state.summary = pending;
      render();
    }
    return api('/summaries/' + encodeURIComponent(summaryId) + '/step', { method: 'POST' })
      .then(function (data) {
        state.summaryRunning = false;
        state.summary = data.summary || state.summary;
        // failed 也走 200：模型失败不是接口失败，人话说明在 message 里
        state.summaryError = data.failed ? (data.message || '这次总结没成功') : '';
        render();
        if (!data.failed) loadSummaries(state.detail && state.detail.id);
      })
      .catch(function (error) {
        state.summaryRunning = false;
        state.summaryError = (error && error.message) || '总结失败';
        render();
      });
  }

  function retrySummary() {
    var s = state.summary;
    if (!s || !s.id) return;
    state.summaryRunning = true;
    state.summaryError = '';
    render();
    runSummaryStep(s.id);
  }

  function summaryHeadHtml() {
    var s = state.summary;
    var src = s && s.sourceVersionId ? findVersion(s.sourceVersionId) : confirmedVersion();
    var bits = [];
    if (src) bits.push('基于 ' + versionLabel(src) + (src.isConfirmed ? ' · 正式稿' : ''));
    if (s && s.model) bits.push(s.model);
    if (s && s.createdAt) bits.push(fmtDate(s.createdAt));
    if (s && s.charCount) bits.push(fmtCount(s.charCount) + ' 字');
    return (
      '<div class="cue-section-h cue-sum-head"><span>总结</span>' +
      '<span class="cue-count">' + esc(bits.join(' · ')) + '</span></div>'
    );
  }

  function summaryListHtml(heading, items) {
    if (!Array.isArray(items) || !items.length) return '';
    return (
      '<div class="cue-sum-block">' +
        '<div class="cue-sum-k">' + esc(heading) + '</div>' +
        '<ul class="cue-sum-list">' +
          items.map(function (item) { return '<li>' + esc(item) + '</li>'; }).join('') +
        '</ul>' +
      '</div>'
    );
  }

  function summaryCardsHtml(s) {
    var d = (s && s.data) || {};
    var out = [];
    if (d.tldr) out.push('<p class="cue-sum-tldr">' + esc(d.tldr) + '</p>');
    out.push(summaryListHtml('关键信息', d.points));
    out.push(summaryListHtml('已定的事', d.decisions));

    if (Array.isArray(d.actions) && d.actions.length) {
      out.push(
        '<div class="cue-sum-block">' +
          '<div class="cue-sum-k">待办</div>' +
          '<div class="cue-sum-acts">' +
            d.actions.map(function (item) {
              var who = item.who || '未指定';
              var when = item.when || '未指定';
              return (
                '<div class="cue-sum-act">' +
                  '<span class="cue-sum-what">' + esc(item.what || '') + '</span>' +
                  '<span class="cue-sum-who">' + esc(who + ' · ' + when) + '</span>' +
                '</div>'
              );
            }).join('') +
          '</div>' +
        '</div>'
      );
    }

    if (Array.isArray(d.numbers) && d.numbers.length) {
      out.push(
        '<div class="cue-sum-block">' +
          '<div class="cue-sum-k">关键数字</div>' +
          '<div class="cue-sum-nums">' +
            d.numbers.map(function (item) {
              return (
                '<div class="cue-sum-num">' +
                  '<span class="cue-sum-v">' + esc(item.value || '') + '</span>' +
                  (item.context ? '<span class="cue-sum-c">' + esc(item.context) + '</span>' : '') +
                '</div>'
              );
            }).join('') +
          '</div>' +
        '</div>'
      );
    }

    out.push(summaryListHtml('风险与待确认', d.risks));

    if (Array.isArray(d.quotes) && d.quotes.length) {
      out.push(
        '<div class="cue-sum-block">' +
          '<div class="cue-sum-k">原话</div>' +
          d.quotes.map(function (item) { return '<blockquote>' + esc(item) + '</blockquote>'; }).join('') +
        '</div>'
      );
    }

    var notes = Array.isArray(s && s.review) ? s.review : [];
    if (notes.length) {
      out.push(
        '<div class="cue-sum-warn">' +
          notes.map(function (note) {
            return '<div class="cue-note-row">' + esc(note.message || '') + '</div>';
          }).join('') +
        '</div>'
      );
    }

    return out.join('');
  }

  /**
   * 总结区块的四种状态：没正式稿 / 空 / 在跑 / 出结果（或失败）。
   * 刻意不做「本地乐观显示」：一字一句都以服务端那份为准，避免页面上出现库里不存在的纪要。
   */
  function summaryHtml() {
    var confirmed = confirmedVersion();
    var head = summaryHeadHtml();
    var s = state.summary;

    if (!confirmed && !s) {
      return (
        head +
        '<div class="cue-sum cue-sum-empty">' +
          '总结只从<b>已确认的正式文稿</b>出发。先在下面挑好一版，点「确认这一版」，再回来生成。' +
        '</div>'
      );
    }

    var body = [];
    if (state.summaryRunning) {
      body.push('<div class="cue-sum cue-sum-run">正在总结…一次调用，通常二三十秒。</div>');
    } else if (state.summaryError) {
      body.push(
        '<div class="cue-sum cue-sum-fail">' +
          '<b>这次总结没成功</b>' + esc(state.summaryError) +
          '<button type="button" class="btn btn-ghost" id="cueSummaryRetry">重试</button>' +
        '</div>'
      );
    } else if (!s) {
      body.push(
        '<div class="cue-sum cue-sum-empty">' +
          '还没有总结。基于 ' + esc(confirmed ? versionLabel(confirmed) : '正式稿') + ' 生成一份，' +
          '模型只读这一版已确认的正文。' +
        '</div>'
      );
    } else {
      body.push('<div class="cue-sum">' + summaryCardsHtml(s) + '</div>');
    }

    var buttons = [];
    if (s && !state.summaryRunning && !state.summaryError) {
      buttons.push('<button type="button" class="btn btn-ghost" id="cueSummaryCopy">复制 Markdown</button>');
      buttons.push('<button type="button" class="btn btn-ghost" id="cueSummaryRedo">重新生成</button>');
    } else if (!s && !state.summaryRunning && !state.summaryError && confirmed) {
      buttons.push('<button type="button" class="btn btn-primary" id="cueSummaryStart">生成总结</button>');
    }
    if (buttons.length) body.push('<div class="cue-actions cue-actions-main">' + buttons.join('') + '</div>');

    return head + body.join('');
  }

  function bindSummary() {
    var start = $('cueSummaryStart');
    if (start) {
      start.addEventListener('click', function () {
        start.disabled = true;
        startSummary(false);
      });
    }
    var redo = $('cueSummaryRedo');
    if (redo) {
      redo.addEventListener('click', function () {
        if (!window.confirm('重新生成会再调一次模型（会花一次钱），旧的总结仍留在历史里。继续吗？')) return;
        redo.disabled = true;
        startSummary(true);
      });
    }
    var retry = $('cueSummaryRetry');
    if (retry) {
      retry.addEventListener('click', function () {
        retry.disabled = true;
        retrySummary();
      });
    }
    var copy = $('cueSummaryCopy');
    if (copy) {
      copy.addEventListener('click', function () {
        var s2 = state.summary;
        if (!s2 || !s2.content) return;
        copyText(s2.content)
          .then(function (ok) {
            toast(ok ? '总结已复制为 Markdown' : '复制失败，请长按选择', ok ? 'ok' : 'error');
          })
          .catch(function () {
            toast('复制失败，请长按选择', 'error');
          });
      });
    }
  }

  /* ------------------------------ 对比与标记 ------------------------------- */

  var KIND_LABEL = {
    person: '人名',
    org: '公司',
    amount: '金额',
    date: '日期',
    term: '术语'
  };

  function originalVersion() {
    var versions = (state.detail && state.detail.versions) || [];
    for (var i = 0; i < versions.length; i += 1) {
      if (versions[i].versionType === 'original') return versions[i];
    }
    return null;
  }

  /** 把待确认片段在正文里标出来。只标第一处 —— 多处出现时后端已判定不可定位。 */
  function textWithMark(content) {
    var text = String(content == null ? '' : content);
    var quote = state.highlight;
    if (!quote) return esc(text);
    var at = text.indexOf(quote);
    if (at < 0) return esc(text);
    return (
      esc(text.slice(0, at)) +
      '<mark class="cue-mark">' + esc(quote) + '</mark>' +
      esc(text.slice(at + quote.length))
    );
  }

  function diffLineHtml(op) {
    if (!op) return '';
    if (op.type === 'same') return '<div class="cue-dl">' + esc(op.text) + '</div>';
    if (op.type === 'del') return '<div class="cue-dl is-del"><del>' + esc(op.text) + '</del></div>';
    if (op.type === 'ins') return '<div class="cue-dl is-ins"><ins>' + esc(op.text) + '</ins></div>';
    if (op.type === 'change') {
      var parts = (op.parts || []).map(function (part) {
        if (part.type === 'del') return '<del>' + esc(part.text) + '</del>';
        if (part.type === 'ins') return '<ins>' + esc(part.text) + '</ins>';
        return esc(part.text);
      }).join('');
      return '<div class="cue-dl is-change">' + parts + '</div>';
    }
    return '';
  }

  function bodyHtml() {
    var t = state.transcript;
    if (!t) return '<div class="cue-loading">正在取全文…</div>';
    if (state.showDiff && state.diffOps) {
      return '<div class="cue-diff">' + state.diffOps.map(diffLineHtml).join('') + '</div>';
    }
    return '<div class="cue-text">' + textWithMark(t.content) + '</div>';
  }

  /** 复核提示：待确认的原始片段 + 压缩/数字这类整段提醒，两拨分开列。 */
  function reviewHtml() {
    var t = state.transcript;
    if (!t) return '';
    var flags = Array.isArray(t.flags) ? t.flags : [];
    var notes = Array.isArray(t.review) ? t.review : [];
    if (!flags.length && !notes.length) return '';

    var rows = flags.map(function (flag) {
      var quote = String(flag.quote || '');
      var kind = KIND_LABEL[flag.kind] || '待确认';
      var locatable = flag.locatable !== false;
      var detail = String(flag.reason || '');
      if (flag.suggestion) detail += (detail ? '；' : '') + '建议核对：' + flag.suggestion;
      if (!locatable) detail = '正文里出现 ' + (flag.occurrences || 2) + ' 次，位置不唯一，只在列表里提示';

      return (
        '<button type="button" class="cue-flag' + (locatable ? '' : ' is-unlocated') + '"' +
        (locatable ? ' data-flag="' + esc(quote) + '"' : ' disabled') + '>' +
          '<span class="cue-flag-top">' +
            '<span class="cue-flag-k">' + esc(kind) + '</span>' +
            '<span class="cue-flag-q">' + esc(quote) + '</span>' +
          '</span>' +
          '<span class="cue-flag-r">' + esc(detail) + '</span>' +
        '</button>'
      );
    }).concat(notes.map(function (note) {
      return '<div class="cue-note-row">' + esc(note.message || '') + '</div>';
    }));

    var head = [];
    if (flags.length) head.push('待确认 ' + flags.length + ' 处');
    if (notes.length) head.push('复核提示 ' + notes.length + ' 条');

    return (
      '<div class="cue-review">' +
        '<div class="cue-review-h">' + esc(head.join(' · ')) + '</div>' +
        rows.join('') +
      '</div>'
    );
  }

  function computeDiff() {
    var t = state.transcript;
    if (!t || !state.diffBase || !window.CueDiff) return;
    var ops = window.CueDiff.diffLines(state.diffBase.content, t.content);
    state.diffOps = ops;
    state.diffSummary = window.CueDiff.diffSummary(ops);
    state.showDiff = true;
    state.highlight = '';
    render();
  }

  function toggleDiff() {
    if (state.showDiff) {
      state.showDiff = false;
      render();
      return;
    }
    var t = state.transcript;
    var base = originalVersion();
    if (!t || !base) return;
    if (base.id === t.id) {
      toast('这一版就是原文，没什么可比的', 'error');
      return;
    }
    if (!window.CueDiff) {
      toast('对比功能没加载出来，刷新一下页面', 'error');
      return;
    }
    if (state.diffBase && state.diffBase.id === base.id) {
      computeDiff();
      return;
    }
    api('/transcripts/' + encodeURIComponent(base.id))
      .then(function (data) {
        state.diffBase = { id: base.id, content: data.transcript.content };
        computeDiff();
      })
      .catch(function (error) {
        toast((error && error.message) || '取原文失败', 'error');
      });
  }

  function locateFlag(quote) {
    // 对比视图里没有正文锚点，先切回正文再标
    state.showDiff = false;
    state.highlight = quote;
    render();
    var mark = root && root.querySelector ? root.querySelector('.cue-mark') : null;
    if (mark && mark.scrollIntoView) {
      mark.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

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

    var chips = (rec.versions || []).map(versionChipHtml).join('');
    var t = state.transcript;
    var head = t
      ? '<span>' +
          esc(versionLabel(t) + (t.isConfirmed ? ' · 已确认' : '') +
            (state.showDiff
              ? ' · 对比原文 · 改动 ' + ((state.diffSummary && state.diffSummary.total) || 0) + ' 处'
              : '')) +
        '</span>' +
        '<span class="cue-count">' + fmtCount(t.charCount) + ' 字</span>'
      : '<span>正文</span><span class="cue-count">正在取全文…</span>';

    var body = state.editing ? editorHtml() : bodyHtml();
    var review = state.editing ? '' : reviewHtml();

    return (
      '<button type="button" class="cue-back" id="cueBack">‹ 全部录音</button>' +
      '<h3 class="cue-detail-title">' + esc(rec.title || '未命名录音') + '</h3>' +
      '<div class="cue-detail-meta">' + esc(meta.filter(Boolean).join(' · ')) + '</div>' +
      '<div class="cue-section-h"><span>文稿版本</span>' +
        '<span class="cue-count">' + fmtCount(rec.versions.length) + ' 版</span></div>' +
      '<div class="cue-versions">' + chips + '</div>' +
      versionStateHtml() +
      (state.editing ? '' : summaryHtml()) +
      (state.editing ? '' : runPanelHtml()) +
      (state.editing || (state.run && state.run.status === 'running') ? '' : detailActionsHtml(t)) +
      '<div class="cue-section-h">' + head + '</div>' +
      review +
      body +
      (state.editing ? '' :
        '<div class="cue-actions">' +
          '<button type="button" class="btn btn-ghost" id="cueCopy">复制全文</button>' +
          '<button type="button" class="btn btn-ghost" id="cueRename">改标题</button>' +
          '<button type="button" class="btn btn-ghost is-danger" id="cueDelete">删除</button>' +
        '</div>')
    );
  }

  function bindDetail() {
    bindSummary();

    var back = $('cueBack');
    if (back) {
      back.addEventListener('click', function () {
        state.view = 'list';
        state.detail = null;
        state.transcript = null;
        state.editing = null;
        render();
        // 回来时顺手续一下列表：可能在详情里删过东西
        loadList(true);
      });
    }

    var vers = root.querySelectorAll('[data-ver]');
    Array.prototype.forEach.call(vers, function (btn) {
      btn.addEventListener('click', function () {
        if (state.editing) {
          if (!window.confirm('正在编辑的这一版还没保存，切走就丢了。要继续吗？')) return;
          state.editing = null;
        }
        loadTranscript(btn.getAttribute('data-ver'));
      });
    });

    var edit = $('cueEdit');
    if (edit) {
      edit.addEventListener('click', function () {
        var t = state.transcript;
        if (!t) return;
        if (t.versionType === 'original') {
          toast('原文只读，不能直接改', 'error');
          return;
        }
        state.editing = { parentId: t.id, text: t.content, note: '' };
        render();
      });
    }

    var cancelEdit = $('cueEditCancel');
    if (cancelEdit) {
      cancelEdit.addEventListener('click', function () {
        state.editing = null;
        render();
      });
    }

    var editText = $('cueEditText');
    if (editText) {
      editText.addEventListener('input', function () {
        var counter = $('cueEditCount');
        if (counter) counter.textContent = fmtCount(editText.value.length) + ' 字';
      });
    }

    var save = $('cueEditSave');
    if (save) {
      save.addEventListener('click', function () {
        var rec = state.detail;
        var e = state.editing;
        if (!rec || !e) return;
        var area = $('cueEditText');
        var noteEl = $('cueEditNote');
        var content = area ? area.value : '';
        if (!content.trim()) {
          toast('正文是空的，存不成新版本', 'error');
          return;
        }
        var parent = findVersion(e.parentId);
        if (parent && state.transcript && state.transcript.id === parent.id
            && content === state.transcript.content) {
          if (!window.confirm('正文和 v' + parent.versionNo + ' 一模一样，还要另存一版吗？')) return;
        }
        save.disabled = true;
        api('/recordings/' + encodeURIComponent(rec.id) + '/versions', {
          method: 'POST',
          body: {
            parentVersionId: e.parentId,
            content: content,
            note: (noteEl && noteEl.value || '').trim()
          }
        })
          .then(function (data) {
            var id = data.version && data.version.id;
            toast('已保存为 v' + (data.version ? data.version.versionNo : '新版本'), 'ok');
            state.editing = null;
            return refreshDetail(rec.id, id);
          })
          .catch(function (error) {
            save.disabled = false;
            toast((error && error.message) || '保存失败', 'error');
          });
      });
    }

    var diffBtn = $('cueDiff');
    if (diffBtn) {
      diffBtn.addEventListener('click', function () {
        toggleDiff();
      });
    }

    var flagBtns = root.querySelectorAll('[data-flag]');
    Array.prototype.forEach.call(flagBtns, function (btn) {
      btn.addEventListener('click', function () {
        locateFlag(btn.getAttribute('data-flag'));
      });
    });

    var confirmBtn = $('cueConfirm');
    if (confirmBtn && !confirmBtn.disabled) {
      confirmBtn.addEventListener('click', function () {
        var rec = state.detail;
        var t = state.transcript;
        if (!rec || !t) return;
        var msg = '确认 v' + t.versionNo + ' 为这篇录音的正式文稿？\n\n';
        if (state.confirmedVersionId && state.confirmedVersionId !== t.id) {
          var old = findVersion(state.confirmedVersionId);
          msg += '这会取消 v' + (old ? old.versionNo : '当前正式版') + ' 的确认。\n';
        }
        msg += '之后 AI 总结只认这一版。';
        if (!window.confirm(msg)) return;
        confirmBtn.disabled = true;
        api('/versions/' + encodeURIComponent(t.id) + '/confirm', { method: 'POST' })
          .then(function () {
            toast('已确认为正式文稿', 'ok');
            return refreshDetail(rec.id, t.id);
          })
          .catch(function (error) {
            confirmBtn.disabled = false;
            toast((error && error.message) || '确认失败', 'error');
          });
      });
    }

    var optimize = $('cueOptimize');
    if (optimize) {
      optimize.addEventListener('click', function () {
        startOptimize();
      });
    }

    var runGo = $('cueRunGo');
    if (runGo && state.run) {
      runGo.addEventListener('click', function () {
        var id = state.run.id;
        state.runError = '';
        state.runId = id;
        render();
        pumpRun(id);
      });
    }

    var runCancel = $('cueRunCancel');
    if (runCancel) {
      runCancel.addEventListener('click', function () {
        cancelRun();
      });
    }

    var runRetry = $('cueRunRetry');
    if (runRetry) {
      runRetry.addEventListener('click', function () {
        retryRun();
      });
    }

    var runRestart = $('cueRunRestart');
    if (runRestart) {
      runRestart.addEventListener('click', function () {
        startOptimize();
      });
    }

    var copy = $('cueCopy');
    if (copy) {
      copy.addEventListener('click', function () {
        if (!state.transcript) return;
        copyText(state.transcript.content).then(function (ok) {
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
            state.transcript = null;
            state.editing = null;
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

  /** 把服务端返回的详情落到本地状态。所有"当前版本/正式版本"都以这里为准。 */
  function applyDetail(data, viewVersionId) {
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
    state.activeVersionId = data.activeVersionId || data.currentVersionId || '';
    state.confirmedVersionId = data.confirmedVersionId || '';
    state.viewVersionId = viewVersionId || data.currentVersionId || '';
  }

  function openDetail(id) {
    state.view = 'detail';
    state.detail = null;
    state.transcript = null;
    state.editing = null;
    state.viewVersionId = '';
    state.activeVersionId = '';
    state.confirmedVersionId = '';
    state.run = null;
    state.runChunks = [];
    state.runId = '';
    state.runError = '';
    state.showDiff = false;
    state.diffBase = null;
    state.diffOps = null;
    state.diffSummary = null;
    state.highlight = '';
    state.summary = null;
    state.summaries = [];
    state.summaryLoading = false;
    state.summaryRunning = false;
    state.summaryError = '';
    render();

    api('/recordings/' + encodeURIComponent(id))
      .then(function (data) {
        state.needAuth = false;
        applyDetail(data, data.currentVersionId);
        render();
        // 正文和任务状态分两条线拉：哪个慢都不该挡住另一个
        loadRunState(data.recording.id);
        loadSummaries(data.recording.id);
        if (state.viewVersionId) return loadTranscript(state.viewVersionId);
      })
      .catch(function (error) {
        state.view = 'list';
        handleError(error);
        render();
      });
  }

  /**
   * 重新拉详情 + 打开指定版本。
   * 另存新版本、确认之后都走这里 —— 不从本地数组里"猜"新状态，
   * 界面上的每一个"当前 / 已确认"标记都来自这次返回的库内事实。
   */
  function refreshDetail(id, keepVersionId) {
    return api('/recordings/' + encodeURIComponent(id))
      .then(function (data) {
        applyDetail(data, keepVersionId || state.viewVersionId);
        render();
        loadSummaries(data.recording.id);
        return loadTranscript(state.viewVersionId);
      })
      .catch(function (error) {
        handleError(error);
        toast((error && error.message) || '刷新失败', 'error');
      });
  }

  function loadTranscript(versionId) {
    if (!versionId) return Promise.resolve();
    state.viewVersionId = versionId;
    state.transcript = null;
    state.showDiff = false;
    state.diffOps = null;
    state.diffSummary = null;
    state.highlight = '';
    render();
    return api('/transcripts/' + encodeURIComponent(versionId))
      .then(function (data) {
        // 用户可能在等的时候又点回列表、或点了别的版本，别把旧结果写回去
        if (state.view !== 'detail' || state.viewVersionId !== versionId) return;
        state.transcript = data.transcript;
        render();
      })
      .catch(function (error) {
        handleError(error);
        toast((error && error.message) || '取全文失败', 'error');
      });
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

  /* ------------------------------ 抽屉里那一行 ------------------------------ */

  /** 左边栏抽屉里「AI 录音」下面那行小字：有录音就报条数，没登录就说没登录。 */
  function syncMenuSub() {
    var sub = $('menuCueSub');
    var badge = $('menuCueNum');
    if (!sub) return;
    if (!signedIn()) {
      sub.textContent = '从草稿转过来';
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
   * 抽屉那行小字专用：只拉一条，拿总数和最新时间。
   * 不在启动时拉全量列表 —— 抽屉可能根本不打开，没必要为一行字多跑一趟。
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
      state.transcript = null;
      state.editing = null;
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
        else render();
        return;
      }
      // 退出登录：立刻把内容抹掉，别让面板里还挂着刚才那批录音
      state.needAuth = true;
      state.items = [];
      state.detail = null;
      state.transcript = null;
      state.editing = null;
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
