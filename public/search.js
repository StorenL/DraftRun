/* 站内搜索：零依赖。
 *
 * 索引分两层：
 *   /search.json          元信息（标题、副标题、摘要、标签），几 KB，打开就取
 *   /search-index/N.json  倒排索引分片（词 → 文章序号），按 token 哈希切成 16 片
 *
 * 输入时先出元信息结果；命中的分片到了再叠一版，只加载用到的那几片。
 */
(function () {
  "use strict";

  var SHARD_N = 16;
  // 分片地址的版本串，由构建脚本注入（见 build.py 的 stamp_assets）
  var SHARD_V = "?v=9c92ffe7";

  var data = null;
  var loading = null;
  var shards = {}; // 分片号 -> { token: "0,3,7" }
  var pending = {}; // 分片号 -> Promise
  var hits = {}; // 文章序号 -> 命中词数
  var root, input, list, empty;
  var lastFocus = null;

  /* ---------- DOM ---------- */

  function build() {
    root = document.createElement("div");
    root.className = "search";
    root.hidden = true;
    root.innerHTML =
      '<div class="search__backdrop" data-close></div>' +
      '<div class="search__panel" role="dialog" aria-modal="true" aria-label="搜索文章">' +
      '  <div class="search__field">' +
      '    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">' +
      '      <circle cx="10.5" cy="10.5" r="6.5" /><path d="m19.5 19.5-4-4" />' +
      "    </svg>" +
      '    <input type="search" placeholder="搜索标题、摘要、小节…" autocomplete="off" spellcheck="false" aria-label="搜索关键词" />' +
      '    <kbd>Esc</kbd>' +
      "  </div>" +
      '  <div class="search__results" role="listbox" aria-label="搜索结果"></div>' +
      '  <p class="search__empty" hidden>没有匹配的文章</p>' +
      '  <p class="search__hint">↑↓ 选择 · Enter 打开</p>' +
      "</div>";
    document.body.appendChild(root);

    input = root.querySelector("input");
    list = root.querySelector(".search__results");
    empty = root.querySelector(".search__empty");

    root.addEventListener("click", function (e) {
      if (e.target.hasAttribute("data-close")) close();
    });
    input.addEventListener("input", render);
    input.addEventListener("keydown", onKey);
  }

  /* ---------- 打开 / 关闭 ---------- */

  function open() {
    if (!root) build();
    lastFocus = document.activeElement;
    root.hidden = false;
    document.documentElement.classList.add("is-searching");
    input.value = "";
    render();
    load();
    input.focus();
  }

  function close() {
    if (!root || root.hidden) return;
    root.hidden = true;
    document.documentElement.classList.remove("is-searching");
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  /* ---------- 元信息 ---------- */

  function load() {
    if (data || loading) return;
    loading = fetch("/search.json?v=ba4eb2ac")
      .then(function (r) { return r.json(); })
      .then(function (rows) {
        data = rows;
        render();
      })
      .catch(function () {
        data = [];
        empty.hidden = false;
        empty.textContent = "搜索索引加载失败";
      });
  }

  /* ---------- 分片索引 ---------- */

  // 与 build.py 的 tokenize 保持一致：
  // 英文/数字取长度 >= 2 的连续串；中文取单字，再加相邻两字
  function tokenize(q) {
    q = q.toLowerCase();
    var out = {};
    var ascii = q.match(/[a-z0-9_+.\-]{2,}/g) || [];
    ascii.forEach(function (w) { out[w] = 1; });
    var chars = q.match(/[\u4e00-\u9fff]/g) || [];
    chars.forEach(function (ch) { out[ch] = 1; });
    for (var i = 0; i < chars.length - 1; i++) {
      // 只取在查询里真的相邻的两字
      out[chars[i] + chars[i + 1]] = 1;
    }
    return Object.keys(out);
  }

  function fnv(token) {
    var h = 2166136261;
    for (var i = 0; i < token.length; i++) {
      h ^= token.charCodeAt(i);
      // 必须用 Math.imul：h * 16777619 会超过 2^53，JS 的浮点乘法丢精度，
      // 算出来的分片号和构建脚本对不上，查什么都是空的
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h % SHARD_N;
  }

  function loadShard(n, done) {
    if (shards[n]) { done(); return; }
    if (!pending[n]) {
      pending[n] = fetch("/search-index/" + n + ".json" + SHARD_V)
        .then(function (r) { return r.json(); })
        .then(function (payload) {
          shards[n] = payload;
        })
        .catch(function () {
          shards[n] = {};
        });
    }
    pending[n].then(done);
  }

  // 按 token 取它所在的分片，统计每篇文章命中了几个词
  function lookup(tokens, done) {
    hits = {};
    if (!tokens.length) { done(); return; }
    var left = tokens.length;
    tokens.forEach(function (token) {
      loadShard(fnv(token), function () {
        var list = shards[fnv(token)][token];
        if (list) {
          list.split(",").forEach(function (i) {
            hits[i] = (hits[i] || 0) + 1;
          });
        }
        if (--left === 0) done();
      });
    });
  }

  /* ---------- 打分 ---------- */

  function score(item, q, index, tokens) {
    var total = 0;
    var title = item.title.toLowerCase();
    var dek = (item.dek || "").toLowerCase();
    var exc = (item.excerpt || "").toLowerCase();
    var tag = (item.tag || "").toLowerCase();

    if (title.indexOf(q) >= 0) total += title.indexOf(q) === 0 ? 120 : 80;
    if (tag.indexOf(q) >= 0) total += 40;
    if (dek.indexOf(q) >= 0) total += 35;
    if (exc.indexOf(q) >= 0) total += 25;

    // 正文命中：命中几个词加几分，全中就再加一档
    var hit = hits[index] || 0;
    if (hit) {
      total += hit * 18;
      if (tokens.length && hit === tokens.length) total += 25;
    }

    // 中文没有词边界，整串搜不到时退回按字命中；
    // 英文绝不能这么做——"binder" 里的 i、n、d 几乎每篇都有，会全是噪音
    if (!/[a-z0-9]/i.test(q)) {
      var n = 0;
      for (var i = 0; i < q.length; i++) {
        if (title.indexOf(q[i]) >= 0) n += 1;
      }
      if (n > 1) total += Math.round((n / q.length) * 20);
    }
    return total;
  }

  /* ---------- 渲染 ---------- */

  function render() {
    if (!data) return;
    var q = input.value.trim().toLowerCase();
    var tokens = q ? tokenize(q) : [];
    var rows = data;

    if (q) {
      rows = data
        .map(function (item, i) {
          return { item: item, s: score(item, q, i, tokens) };
        })
        .filter(function (r) { return r.s > 0; })
        .sort(function (a, b) { return b.s - a.s; })
        .map(function (r) { return r.item; });
    }

    draw(rows, q);

    // 元信息结果先出来，分片到了再重画一次
    if (tokens.length) {
      lookup(tokens, function () {
        if (input.value.trim().toLowerCase() !== q) return; // 期间又改了输入
        var again = data
          .map(function (item, i) {
            return { item: item, s: score(item, q, i, tokens) };
          })
          .filter(function (r) { return r.s > 0; })
          .sort(function (a, b) { return b.s - a.s; })
          .map(function (r) { return r.item; });
        draw(again, q);
      });
    }
  }

  function draw(rows, q) {
    list.innerHTML = "";
    empty.hidden = rows.length > 0;
    if (!rows.length) {
      empty.textContent = q ? "没有匹配的文章" : "";
      return;
    }
    rows.slice(0, 12).forEach(function (item, i) {
      var a = document.createElement("a");
      a.className = "search__item";
      a.href = item.url;
      a.setAttribute("role", "option");
      if (i === 0) a.classList.add("is-active");
      a.innerHTML =
        '<span class="search__title"></span><span class="search__meta"></span>';
      a.querySelector(".search__title").textContent = item.title;
      a.querySelector(".search__meta").textContent = [item.tag, item.dek]
        .filter(Boolean)
        .join(" · ");
      a.addEventListener("pointerenter", function () {
        list.querySelectorAll(".is-active").forEach(function (el) {
          el.classList.remove("is-active");
        });
        a.classList.add("is-active");
      });
      list.appendChild(a);
    });
  }

  /* ---------- 键盘 ---------- */

  function onKey(e) {
    var items = Array.prototype.slice.call(list.querySelectorAll(".search__item"));
    if (!items.length) return;
    var idx = items.findIndex(function (el) {
      return el.classList.contains("is-active");
    });
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      idx = e.key === "ArrowDown" ? idx + 1 : idx - 1;
      if (idx < 0) idx = items.length - 1;
      if (idx >= items.length) idx = 0;
      items.forEach(function (el) { el.classList.remove("is-active"); });
      items[idx].classList.add("is-active");
      items[idx].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (items[idx]) window.location.href = items[idx].href;
    }
  }

  /* ---------- 绑定 ---------- */

  function init() {
    document.querySelectorAll("[data-search]").forEach(function (btn) {
      btn.addEventListener("click", function (e) {
        e.preventDefault();
        open();
      });
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") close();
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        root && !root.hidden ? close() : open();
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
