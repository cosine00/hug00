/* ==========================================================================
   Cue Studio · 文稿差异（纯函数，不碰 DOM、不发请求）
   ─────────────────────────────────────────────────────────────────────────
   写作页那套 aiDiffBlocks 在主脚本的闭包里，拿不到也不该去撬它 —— 这里独立一份，
   只服务「当前版本 vs 原始转写」。

   两层对齐
   ────────
   1. 行（段落）级：最长公共子序列，先把整段没动过的对上；
   2. 字符级：只在「对不上的那几行」内部再算一次，用来突出改了哪几个字。

   两条硬约束
   ──────────
   · 手机不能卡死：LCS 是 O(n·m)，段数一多、行长一长就必须走降级路径。
     段数超 200×200、字符区超 25 万格，一律退化成「整块删 + 整块加」，
     结果仍然正确（能还原两边），只是定位不细。
   · 可还原：把 same / del / change(a) 按序拼起来，必须逐行等于原文；
     把 same / ins / change(b) 拼起来，必须逐行等于新稿。测试盯的就是这条。
   ========================================================================== */

(function (global) {
  'use strict';

  /** 行对齐的 DP 上限：200 行 × 200 行。再多就按位置硬对，不烧 CPU。 */
  var MAX_LINE_CELLS = 40000;
  /** 字符对齐的 DP 上限：25 万格。超了就整块删加，绝不逐字比。 */
  var MAX_CHAR_CELLS = 250000;

  /**
   * 切成「行」。空白行直接丢掉 —— 转写里空行只是呼吸，参与对齐会把
   * 一整段挪动误判成十几行全删全加。
   */
  function splitLines(text) {
    return String(text == null ? '' : text)
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map(function (line) {
        return line.trim();
      })
      .filter(function (line) {
        return line.length > 0;
      });
  }

  /** 自底向上的 LCS 长度表。改动小的时候比递归 + 缓存省事得多。 */
  function lcsTable(a, b) {
    var n = a.length;
    var m = b.length;
    var dp = new Array(n + 1);
    var i;
    var j;
    for (i = 0; i <= n; i += 1) dp[i] = new Uint32Array(m + 1);
    for (i = n - 1; i >= 0; i -= 1) {
      for (j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    return dp;
  }

  /** 字符级：掐掉公共前后缀，只在中间那段算 LCS。 */
  function diffChars(aText, bText) {
    var a = String(aText == null ? '' : aText);
    var b = String(bText == null ? '' : bText);
    if (a === b) return a ? [{ type: 'same', text: a }] : [];

    var start = 0;
    while (start < a.length && start < b.length && a.charAt(start) === b.charAt(start)) {
      start += 1;
    }
    var endA = a.length;
    var endB = b.length;
    while (endA > start && endB > start && a.charAt(endA - 1) === b.charAt(endB - 1)) {
      endA -= 1;
      endB -= 1;
    }

    var head = a.slice(0, start);
    var midA = a.slice(start, endA);
    var midB = b.slice(start, endB);
    var tail = a.slice(endA);

    var parts = [];
    if (head) parts.push({ type: 'same', text: head });

    if (midA && midB) {
      if (midA.length * midB.length > MAX_CHAR_CELLS) {
        // 太长了：给出「删了什么、加了什么」也算交代清楚，只是不给逐字定位
        parts.push({ type: 'del', text: midA });
        parts.push({ type: 'ins', text: midB });
      } else {
        parts = parts.concat(lcsChars(midA, midB));
      }
    } else if (midA) {
      parts.push({ type: 'del', text: midA });
    } else if (midB) {
      parts.push({ type: 'ins', text: midB });
    }

    if (tail) parts.push({ type: 'same', text: tail });
    return parts;
  }

  function lcsChars(a, b) {
    var dp = lcsTable(a.split(''), b.split(''));
    var ops = [];
    var i = 0;
    var j = 0;
    while (i < a.length && j < b.length) {
      if (a.charAt(i) === b.charAt(j)) {
        pushText(ops, 'same', a.charAt(i));
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        pushText(ops, 'del', a.charAt(i));
        i += 1;
      } else {
        pushText(ops, 'ins', b.charAt(j));
        j += 1;
      }
    }
    while (i < a.length) {
      pushText(ops, 'del', a.charAt(i));
      i += 1;
    }
    while (j < b.length) {
      pushText(ops, 'ins', b.charAt(j));
      j += 1;
    }
    return ops;
  }

  /** 相邻同类型的合并一下：一个字符一个 span，DOM 会炸。 */
  function pushText(ops, type, text) {
    var last = ops[ops.length - 1];
    if (last && last.type === type) {
      last.text += text;
      return;
    }
    ops.push({ type: type, text: text });
  }

  function changeOp(aLine, bLine) {
    return { type: 'change', a: aLine, b: bLine, parts: diffChars(aLine, bLine) };
  }

  /**
   * 行级差异。返回的每一项：
   *   { type: 'same',   text }
   *   { type: 'del',    text }            只有左边有（AI/人工删掉的）
   *   { type: 'ins',    text }            只有右边有（新加的）
   *   { type: 'change', a, b, parts }     两边都有但不一样，parts 是字符级细分
   */
  function diffLines(aText, bText) {
    var a = splitLines(aText);
    var b = splitLines(bText);
    if (!a.length && !b.length) return [];

    // 段数太多：不做对齐，按位置配对，多出来的当删/加。宁可粗，不可卡。
    if (a.length * b.length > MAX_LINE_CELLS) {
      var opsCoarse = [];
      var pair = Math.min(a.length, b.length);
      for (var t = 0; t < pair; t += 1) {
        opsCoarse.push(a[t] === b[t] ? { type: 'same', text: a[t] } : changeOp(a[t], b[t]));
      }
      for (var u = pair; u < a.length; u += 1) opsCoarse.push({ type: 'del', text: a[u] });
      for (var v = pair; v < b.length; v += 1) opsCoarse.push({ type: 'ins', text: b[v] });
      return opsCoarse;
    }

    var dp = lcsTable(a, b);
    var ops = [];
    var pendingA = [];
    var pendingB = [];

    // 一段连续「对不上」的行，按位置两两配成 change，多出来的算删/加。
    // 边收边配会让「挪了一段位置」变成满屏红绿，攒到最后配更像人眼看到的。
    function flush() {
      var k = Math.min(pendingA.length, pendingB.length);
      for (var x = 0; x < k; x += 1) ops.push(changeOp(pendingA[x], pendingB[x]));
      for (var y = k; y < pendingA.length; y += 1) ops.push({ type: 'del', text: pendingA[y] });
      for (var z = k; z < pendingB.length; z += 1) ops.push({ type: 'ins', text: pendingB[z] });
      pendingA = [];
      pendingB = [];
    }

    var i = 0;
    var j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        flush();
        ops.push({ type: 'same', text: a[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        pendingA.push(a[i]);
        i += 1;
      } else {
        pendingB.push(b[j]);
        j += 1;
      }
    }
    while (i < a.length) {
      pendingA.push(a[i]);
      i += 1;
    }
    while (j < b.length) {
      pendingB.push(b[j]);
      j += 1;
    }
    flush();

    return ops;
  }

  /** 统计：给「改动 N 处」这类提示用。 */
  function diffSummary(ops) {
    var changed = 0;
    var added = 0;
    var removed = 0;
    for (var i = 0; i < ops.length; i += 1) {
      if (ops[i].type === 'change') changed += 1;
      else if (ops[i].type === 'ins') added += 1;
      else if (ops[i].type === 'del') removed += 1;
    }
    return { changed: changed, added: added, removed: removed, total: changed + added + removed };
  }

  var CueDiff = {
    splitLines: splitLines,
    diffLines: diffLines,
    diffChars: diffChars,
    diffSummary: diffSummary
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CueDiff;
  global.CueDiff = CueDiff;
})(typeof globalThis !== 'undefined' ? globalThis : this);
