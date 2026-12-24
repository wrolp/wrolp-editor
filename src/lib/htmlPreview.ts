/**
 * The source handed to the HTML preview frame, and the scripts injected into it.
 *
 * Pure text: the component owns the iframe and the postMessage exchange, and this owns what
 * the frame is made of. Keeping it apart from React means the injected pieces can be run in a
 * browser on their own to check what a document actually sees.
 *
 * What gets injected, in this order, and why:
 *
 * - `<base>` so relative URLs resolve against the document's own folder (the caller supplies
 *   the URL, built from the document's absolute path).
 * - a `<style>` with the app's scrollbar rules for the frame's viewport (`scrollbarCss`), so the
 *   preview's scrollbar is the app's thin one rather than the platform's heavy gutter.
 * - a `<style>` holding the dark conversion (`DARK_PAGE_CSS`): a document-sized sheet with a
 *   clip path that cuts pictures out, so the page turns dark while image colours stay exact.
 * - `HARDENING` first, before any script the document contains: on Windows wry injects Tauri's
 *   globals into every frame, and this takes the bridge to them away before the page can.
 * - `compat` before any script the document contains: the frame's origin is opaque (the sandbox
 *   has no `allow-same-origin`), so `localStorage`, `document.cookie` and `history.pushState`
 *   throw on first touch and a page that uses any of them dies before it draws. In-memory
 *   stand-ins keep those pages running, and the parent keeps a copy across reloads.
 * - `bridge` last: the scroll sync between the frame and the editor, the restyling of that
 *   scrollbar when the theme or the density changes, and the dark conversion being switched on
 *   or off without reloading the page.
 */

/** What the preview page wrote to its in-memory stand-ins, keyed by the document's path. */
export interface PreviewStore {
  local: Record<string, string>
  session: Record<string, string>
  cookie: string
}

export const EMPTY_PREVIEW_STORE: PreviewStore = { local: {}, session: {}, cookie: '' }

/**
 * The two tones the app's scrollbar uses, one per theme. Copied from the palette in `app.css`
 * (`:root` and `:root[data-theme="light"]` — `--scroll-thumb` / `--scroll-thumb-hover`): the
 * frame is a document of its own, so those custom properties do not reach it and the values
 * have to be written out here.
 */
const SCROLLBAR_TONES = {
  dark: { thumb: '#4a4a4a', hover: '#707070' },
  light: { thumb: '#c0c0c0', hover: '#9e9e9e' }
} as const

export type PreviewTheme = keyof typeof SCROLLBAR_TONES

/**
 * The ground a turned page lands on: the PDF reader's night page, and the app's recessed
 * surfaces (`--sunken`).
 */
const DARK_GROUND = '#1a1a1a'

/**
 * A page turned dark without being edited, and without touching a single picture.
 *
 * The document is someone else's stylesheet, so it cannot be re-rendered in a dark palette.
 * Instead of filtering its root — which would run every image through an inversion whose
 * `hue-rotate` step clips saturated colours, measurably changing photos even when a second
 * filter tries to cancel it — this lays a full-viewport sheet over the page. The sheet's
 * `backdrop-filter` turns the page over (`invert(1)` for light and dark, `hue-rotate(180deg)`
 * to put the hues back), and a tenth of white lifts the resulting black to `#1a1a1a` rather
 * than pure black, the same trick the PDF reader's night page uses.
 *
 * The sheet is cut away where a picture sits. The bridge writes a clip path in *document*
 * coordinates — one subpath per image, video, canvas, nested frame and `background-image`
 * element — and the sheet carries it with `clip-path`. Nothing in the sheet, neither the
 * inversion nor the lift, touches those pixels, so their colours come through unchanged.
 * Inline SVG, drawn to match its text, is *not* cut out and flips with the text.
 *
 * The sheet is absolutely positioned at the canvas origin and as tall as the document, so it
 * scrolls with the page. A fixed, viewport-sized sheet with a viewport mask had to be redrawn
 * on every scroll frame; the frame it lagged the compositor behind showed the page's own
 * white where the previous holes had been. With the path in document coordinates a scrolled
 * picture needs no new path at all: only layout that moves it does.
 *
 * The rules are keyed on `html.wrolp-dark`, a class the bridge toggles; the stylesheet itself
 * is constant, so turning the conversion on or off is a repaint, not a reload.
 *
 * `color-scheme: light` pins the UA's canvas and form controls to a light base before the
 * sheet turns them over, so a page that declared a dark scheme still lands on a dark page
 * rather than coming back out light.

 */
export const DARK_PAGE_CSS = `html.wrolp-dark{color-scheme:light;background-color:#fff}
html.wrolp-dark::after{content:"";position:absolute;left:0;top:0;width:var(--wrolp-doc-w,100vw);height:var(--wrolp-doc-h,100vh);z-index:2147483647;pointer-events:none;backdrop-filter:invert(1) hue-rotate(180deg);-webkit-backdrop-filter:invert(1) hue-rotate(180deg);background:rgba(255,255,255,0.1);clip-path:url(#wrolp-clip)}`

/**
 * The app's scrollbar, in the frame's own stylesheet.
 *
 * The frame is a whole document and does not inherit a single rule from `app.css`, so its
 * viewport drew the platform's scrollbar — the one gutter in the app not painted by the app.
 * These are the same declarations the panes list under "Custom scrollbars" (a thin thumb with
 * no track, brighter while hovered, narrower in compact density), with the colours and the
 * width baked in for the reason above.
 *
 * `scrollbar-width` and `scrollbar-color` inherit, so descendants are reset to `auto`: the bar
 * on the viewport is the one that belongs to the pane the app owns, while a scroll box inside
 * the page is the page's own widget — left to its author's `::-webkit-scrollbar`, or to the
 * platform as in any browser.
 *
 * The style is the first thing in the head, so a page that styles its own scrollbar later
 * keeps its look: same specificity, later rule wins.
 *
 * `dark` is a page turned over by `DARK_PAGE_CSS`: that surface is dark whatever the app theme
 * is, so the dark tones apply, and its track is painted rather than left transparent — the
 * dark sheet stops at the scrollbar, and a transparent track would leave a white strip down
 * the side of a dark page.
 */
export function scrollbarCss(
  theme: PreviewTheme,
  compact: boolean,
  dark: boolean
): string {
  const tone = dark ? SCROLLBAR_TONES.dark : SCROLLBAR_TONES[theme]
  const track = dark ? DARK_GROUND : 'transparent'
  const size = compact ? '8px' : '10px'
  return `html{scrollbar-width:thin;scrollbar-color:${tone.thumb} ${track}}
html *{scrollbar-width:auto;scrollbar-color:auto}
html::-webkit-scrollbar{width:${size};height:${size}}
html::-webkit-scrollbar-track,html::-webkit-scrollbar-corner{background:${track}}
html::-webkit-scrollbar-thumb{background:${tone.thumb};border:2px solid transparent;background-clip:padding-box;border-radius:6px;transition:background-color .15s ease}
html:hover::-webkit-scrollbar-thumb{background-color:${tone.hover}}`
}

/**
 * JSON for a value embedded in an inline script. `JSON.stringify` leaves `<` alone, so a stored
 * string holding `</script>` would end the tag it sits in; the two line separators are not
 * valid in a string literal in older parsers either. Non-ASCII is escaped too, because the
 * script lands before the document's own `<meta charset>` — a path or a stored value in
 * Chinese must not depend on how the parser guessed the encoding of the bytes before it.
 */
function scriptJson(value: unknown): string {
  const text = JSON.stringify(value)
  if (text === undefined) return 'undefined'
  return text
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}

/**
 * Runs inside the frame, before anything the document itself contains.
 *
 * Tauri's injected globals are removed here, and that is not belt-and-braces: wry states
 * that on Windows "scripts are always added to subframes regardless of the
 * `for_main_frame_only` option" (wry `lib.rs`), so `__TAURI_INTERNALS__` — `invoke`,
 * `convertFileSrc`, the event system — is present inside this frame too. The sandbox stops
 * the page reaching the *parent document* and stops its IPC from being accepted (an opaque
 * origin sends `Origin: null`, which the IPC layer rejects before dispatching, and the
 * frame's own URL is not a local one, which trips the remote-origin guard). Capabilities,
 * though, are granted per window rather than per frame, so those two gates are the only
 * things standing between a local HTML file and this window's permissions. Taking the bridge
 * away as well means a page cannot reach it even if they regress.
 *
 * Both forms are attempted because Tauri's `Object.defineProperty` calls carry no
 * `configurable: true`, which may make the `delete` fail; assigning `undefined` afterwards
 * covers that case.
 */
const HARDENING = `<script>(function(){
  var names = ["__TAURI_INTERNALS__", "__TAURI__", "ipc", "webkit", "chrome"];
  for (var i = 0; i < names.length; i++) {
    try { delete window[names[i]]; } catch (e) {}
    try { window[names[i]] = undefined; } catch (e) {}
  }
})();</script>`

/**
 * Runs inside the frame, before anything the document itself contains.
 *
 * The frame is sandboxed with `allow-scripts` and *without* `allow-same-origin`, so its origin
 * is opaque. That is what keeps it away from this window, and it also means the browser
 * refuses the APIs a page takes for granted: reading `localStorage` throws a SecurityError,
 * `document.cookie` cannot be written, and `history.pushState` refuses to run in a document
 * with a null origin. A page that touches any of them at start-up stops there — it looks like
 * the preview never ran its script at all — even though the scripting itself is allowed.
 *
 * So the stand-ins are installed only when the real thing is unreadable, and keep behaving
 * synchronously (a page reads back what it just stored) while handing the parent a copy. The
 * parent holds that copy for the document's path; the next rebuild of the frame (every edit
 * reloads `srcDoc`) receives it back as the seed, so a refresh of the preview is not a wipe.
 * `sessionStorage` rides along the same way: within one preview it means the same thing.
 *
 * Messages carry the mount's token, like the scroll bridge, so the parent only stores what
 * came from the frame it handed the token to.
 */
function compatScript(token: string, path: string, store: PreviewStore): string {
  return `<script>(function(){
  var TOKEN = ${scriptJson(token)};
  var PATH = ${scriptJson(path)};
  var SEED = ${scriptJson(store)};
  function own(map, key) { return Object.prototype.hasOwnProperty.call(map, key); }
  function toMap(source) {
    var map = Object.create(null);
    if (source) {
      for (var key in source) if (own(source, key)) map[key] = String(source[key]);
    }
    return map;
  }
  var data = { local: toMap(SEED.local), session: toMap(SEED.session) };
  var queued = false;
  function snapshot(map) {
    var out = Object.create(null);
    for (var key in map) out[key] = map[key];
    return out;
  }
  function cookieText() {
    var parts = [];
    for (var name in cookies) parts.push(name + "=" + cookies[name]);
    return parts.join("; ");
  }
  function flush() {
    queued = false;
    parent.postMessage({
      t: "wrolp:store",
      token: TOKEN,
      path: PATH,
      local: snapshot(data.local),
      session: snapshot(data.session),
      cookie: cookieText()
    }, "*");
  }
  function changed() {
    if (queued) return;
    queued = true;
    setTimeout(flush, 0);
  }
  function makeStorage(area) {
    var api = {
      getItem: function (key) {
        var k = String(key);
        return own(data[area], k) ? data[area][k] : null;
      },
      setItem: function (key, value) {
        data[area][String(key)] = String(value);
        changed();
      },
      removeItem: function (key) {
        var k = String(key);
        if (!own(data[area], k)) return;
        delete data[area][k];
        changed();
      },
      clear: function () {
        data[area] = Object.create(null);
        changed();
      },
      key: function (index) {
        var keys = Object.keys(data[area]);
        var at = Number(index);
        return at >= 0 && at < keys.length ? keys[at] : null;
      }
    };
    return new Proxy(api, {
      get: function (target, prop) {
        if (prop === "length") return Object.keys(data[area]).length;
        if (prop === Symbol.toStringTag) return "Storage";
        if (typeof prop === "string" && own(target, prop)) return target[prop];
        if (typeof prop === "string" && own(data[area], prop)) return data[area][prop];
        return undefined;
      },
      set: function (target, prop, value) {
        if (typeof prop === "string") {
          data[area][prop] = String(value);
          changed();
        }
        return true;
      },
      deleteProperty: function (target, prop) {
        if (typeof prop === "string" && own(data[area], prop)) {
          delete data[area][prop];
          changed();
        }
        return true;
      },
      has: function (target, prop) {
        return typeof prop === "string" && (own(target, prop) || own(data[area], prop));
      },
      ownKeys: function () {
        return Object.keys(data[area]);
      },
      getOwnPropertyDescriptor: function (target, prop) {
        if (typeof prop === "string" && own(data[area], prop)) {
          return { value: data[area][prop], writable: true, enumerable: true, configurable: true };
        }
        return undefined;
      }
    });
  }
  function define(target, name, descriptor) {
    try { Object.defineProperty(target, name, descriptor); return true; } catch (e) { return false; }
  }
  function readable(name) {
    try { return window[name] !== undefined && window[name] !== null; } catch (e) { return false; }
  }
  if (!readable("localStorage")) {
    define(window, "localStorage", { configurable: true, enumerable: true, value: makeStorage("local") });
  }
  if (!readable("sessionStorage")) {
    define(window, "sessionStorage", { configurable: true, enumerable: true, value: makeStorage("session") });
  }
  var cookies = Object.create(null);
  (function () {
    var pairs = String(SEED.cookie || "").split(";");
    for (var i = 0; i < pairs.length; i++) {
      var at = pairs[i].indexOf("=");
      if (at > 0) cookies[pairs[i].slice(0, at).trim()] = pairs[i].slice(at + 1).trim();
    }
  })();
  function writeCookie(raw) {
    var parts = String(raw).split(";");
    var at = parts[0].indexOf("=");
    if (at <= 0) return;
    var name = parts[0].slice(0, at).trim();
    var value = parts[0].slice(at + 1).trim();
    var expired = false;
    for (var i = 1; i < parts.length; i++) {
      var attr = parts[i].trim().toLowerCase();
      if (attr.indexOf("max-age=") === 0) {
        var secs = parseInt(attr.slice(8), 10);
        if (!isNaN(secs) && secs <= 0) expired = true;
      } else if (attr.indexOf("expires=") === 0) {
        var when = Date.parse(parts[i].trim().slice(8));
        if (!isNaN(when) && when <= Date.now()) expired = true;
      }
    }
    if (expired) delete cookies[name];
    else cookies[name] = value;
    changed();
  }
  define(document, "cookie", {
    configurable: true,
    get: function () { return cookieText(); },
    set: writeCookie
  });
  // about:srcdoc has a null origin, so a single pushState throws. Routers only need the state
  // to read back, and nothing here can change a URL that is not really there.
  (function () {
    var state = null;
    try {
      window.history.pushState = function (next) { state = next === undefined ? null : next; };
      window.history.replaceState = function (next) { state = next === undefined ? null : next; };
      Object.defineProperty(window.history, "state", {
        configurable: true,
        enumerable: true,
        get: function () { return state; }
      });
    } catch (e) {}
  })();
})();</script>`
}

/**
 * The live half of the dark conversion, inside the frame.
 *
 * It writes the cut-outs into the clip path the sheet carries: one subpath per picture, in
 * *document* coordinates — the rectangle a picture occupies on the scrollable canvas, so
 * scrolling the page needs no rewrite at all. The sheet scrolls with the page, and only layout
 * that really moves a picture asks for a new path: resize, image loads, DOM mutations, inner
 * scroll boxes, and the rare fixed or sticky picture, for which the scroll listener runs a
 * repaint.
 *
 * A subpath is added with the even-odd rule: the outer rectangle is the sheet and each cut is
 * an extra loop inside it, so the clip removes the picture's pixels with no colour arithmetic
 * on them — which is why an image in the preview comes out byte-for-byte the colours its
 * author gave it. Because two loops that overlap would cancel back into the sheet, the
 * loops are the *union* of the picture rectangles as disjoint pieces (`unionRects`): a
 * picture laid over another stays whole, and so does the one beneath it.
 *
 * The clip path lives in a tiny SVG made here rather than written into the document source: a
 * `<svg>` placed in `<head>` would end the head by the HTML parser's rules and move
 * everything after it into the body.
 */
function darkController(dark: boolean): string {
  return `
  var darkOn = false;
  var holeTimer = false;
  var needBgScan = false;
  var bgEls = [];
  var holeObserver = null;
  var holeResize = null;
  var lastPath = null;
  var pinned = false;

  // Whether a picture (or any ancestor of it) is pinned to the viewport. Those are the only
  // pictures whose document-coordinate rectangle changes when the page scrolls; for the rest
  // a scroll moves content and sheet together and the path stays valid.
  function isPinned(el) {
    for (var p = el; p && p.nodeType === 1; p = p.parentElement) {
      var pos = getComputedStyle(p).position;
      if (pos === "fixed" || pos === "sticky") return true;
    }
    return false;
  }

  function scanBg() {
    var out = [];
    var all = document.querySelectorAll("*");
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el === document.documentElement || el.id === "wrolp-clip-defs") continue;
      var bg = getComputedStyle(el).backgroundImage;
      if (bg && bg.indexOf("url(") >= 0) out.push(el);
    }
    bgEls = out;
  }

  function ensureClip() {
    if (document.getElementById("wrolp-clip")) return;
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.id = "wrolp-clip-defs";
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("width", "0");
    svg.setAttribute("height", "0");
    svg.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;overflow:hidden;pointer-events:none";
    var clip = document.createElementNS(ns, "clipPath");
    clip.id = "wrolp-clip";
    clip.setAttribute("clipPathUnits", "userSpaceOnUse");
    var path = document.createElementNS(ns, "path");
    path.id = "wrolp-hole-path";
    path.setAttribute("clip-rule", "evenodd");
    path.setAttribute("d", "");
    clip.appendChild(path);
    svg.appendChild(clip);
    document.documentElement.appendChild(svg);
  }

  function num(v) { return Math.round(v * 100) / 100; }

  function unionRects(rects) {
    // Rectangles are [x0, y0, x1, y1]. The sheet clips with the even-odd rule, which cannot
    // express holes that overlap: a pixel inside two of them is crossed three times and
    // reads as inside the sheet again, so a picture laid over another would come back
    // inverted in the overlap. The holes are output as disjoint rectangles covering their
    // union instead: sweep every x edge, merge the y spans present in each strip, then join
    // neighbouring strips that share a y span back into one rectangle.
    var out = [];
    if (!rects.length) return out;
    var xs = [];
    for (var i = 0; i < rects.length; i++) { xs.push(rects[i][0], rects[i][2]); }
    xs.sort(function (a, b) { return a - b; });
    var byBand = {};
    function addStrip(xa, xb, y0, y1) {
      var key = y0 + ":" + y1;
      var prev = byBand[key];
      if (prev && prev[2] === xa) { prev[2] = xb; return; }
      prev = [xa, y0, xb, y1];
      byBand[key] = prev;
      out.push(prev);
    }
    for (var k = 0; k + 1 < xs.length; k++) {
      var xa = xs[k], xb = xs[k + 1];
      if (xb <= xa) continue;
      var spans = [];
      for (var j = 0; j < rects.length; j++) {
        var r = rects[j];
        if (r[0] <= xa && r[2] >= xb) spans.push([r[1], r[3]]);
      }
      if (!spans.length) continue;
      spans.sort(function (a, b) { return a[0] - b[0]; });
      var cur = spans[0];
      for (var s = 1; s < spans.length; s++) {
        if (spans[s][0] <= cur[1]) { if (spans[s][1] > cur[1]) cur[1] = spans[s][1]; }
        else { addStrip(xa, xb, cur[0], cur[1]); cur = spans[s]; }
      }
      addStrip(xa, xb, cur[0], cur[1]);
    }
    return out;
  }

  function paintHoles() {
    holeTimer = false;
    if (!darkOn) return;
    if (needBgScan) { needBgScan = false; scanBg(); }
    var de = document.documentElement;
    // The sheet covers the canvas the page scrolls on: the layout width (no scrollbar) and
    // the full document height. The variables set the ::after box to the same numbers.
    var w = de.clientWidth || window.innerWidth;
    var h = Math.max(de.scrollHeight, document.body ? document.body.scrollHeight : 0);
    if (w <= 0 || h <= 0) return;
    de.style.setProperty("--wrolp-doc-w", w + "px");
    de.style.setProperty("--wrolp-doc-h", h + "px");
    var sx = window.scrollX || 0, sy = window.scrollY || 0;
    var rects = [];
    function cut(r) {
      // The laid-out rectangle itself, not grown: any slack leaves the page's own background
      // un-turned around the picture. Its edge is fractional only when the layout is.
      if (r.width <= 0 || r.height <= 0) return;
      var x0 = num(r.left + sx), y0 = num(r.top + sy);
      var x1 = num(r.left + sx + r.width), y1 = num(r.top + sy + r.height);
      if (x1 <= 0 || y1 <= 0 || x0 >= w || y0 >= h) return;
      if (x0 < 0) x0 = 0;
      if (y0 < 0) y0 = 0;
      if (x1 > w) x1 = w;
      if (y1 > h) y1 = h;
      if (x1 <= x0 || y1 <= y0) return;
      rects.push([x0, y0, x1, y1]);
    }
    var media = document.querySelectorAll("img,video,canvas,iframe,embed,object");
    pinned = false;
    for (var i = 0; i < media.length; i++) {
      if (!pinned && isPinned(media[i])) pinned = true;
      cut(media[i].getBoundingClientRect());
    }
    for (var j = 0; j < bgEls.length; j++) {
      if (!pinned && isPinned(bgEls[j])) pinned = true;
      cut(bgEls[j].getBoundingClientRect());
    }
    var d = "M0 0H" + w + "V" + h + "H0Z";
    var holes = unionRects(rects);
    for (var q = 0; q < holes.length; q++) {
      var hr = holes[q];
      var hw = num(hr[2] - hr[0]), hh = num(hr[3] - hr[1]);
      d += "M" + hr[0] + " " + hr[1] + "h" + hw + "v" + hh + "h-" + hw + "Z";
    }
    if (d === lastPath) return;
    lastPath = d;
    var p = document.getElementById("wrolp-hole-path");
    if (p) p.setAttribute("d", d);
  }

  function scheduleHoles() {
    if (!darkOn || holeTimer) return;
    holeTimer = true;
    requestAnimationFrame(paintHoles);
  }

  function onDarkScroll(e) {
    // Scrolling the page itself moves the content and the sheet together; the path is in
    // document coordinates and stays right without being rebuilt. Only an inner scroll box
    // (whose event target is that box) or a pinned picture needs a repaint.
    if (e.target === document && !pinned) return;
    scheduleHoles();
  }

  function onDarkLoad() { needBgScan = true; scheduleHoles(); }

  function onDarkMutation(records) {
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      // Writing the sheet's size variables on the root (and the path, which the filter
      // below does not watch) is our own work, not a change by the page.
      if (r.target === document.documentElement && r.type === "attributes") continue;
      needBgScan = true;
      scheduleHoles();
      return;
    }
  }

  function startDark() {
    if (darkOn) return;
    darkOn = true;
    ensureClip();
    document.documentElement.classList.add("wrolp-dark");
    needBgScan = true;
    addEventListener("scroll", onDarkScroll, { passive: true, capture: true });
    addEventListener("resize", scheduleHoles);
    addEventListener("load", onDarkLoad, true);
    if (window.MutationObserver) {
      holeObserver = new MutationObserver(onDarkMutation);
      holeObserver.observe(document.documentElement, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ["src", "srcset", "style", "class", "width", "height"]
      });
    }
    if (window.ResizeObserver) {
      holeResize = new ResizeObserver(scheduleHoles);
      holeResize.observe(document.documentElement);
      if (document.body) holeResize.observe(document.body);
    }
    scheduleHoles();
  }

  function stopDark() {
    if (!darkOn) return;
    darkOn = false;
    document.documentElement.classList.remove("wrolp-dark");
    document.documentElement.style.removeProperty("--wrolp-doc-w");
    document.documentElement.style.removeProperty("--wrolp-doc-h");
    removeEventListener("scroll", onDarkScroll, true);
    removeEventListener("resize", scheduleHoles);
    removeEventListener("load", onDarkLoad, true);
    if (holeObserver) { holeObserver.disconnect(); holeObserver = null; }
    if (holeResize) { holeResize.disconnect(); holeResize = null; }
    lastPath = null;
  }

  if (${dark ? 'true' : 'false'}) startDark();
  `
}

/**
 * The scroll bridge. It exists because the frame is sandboxed *without* `allow-same-origin`,
 * so the parent cannot read `contentDocument` and the two panes cannot track each other the
 * way the markdown preview does directly.
 *
 * The bridge stays quiet for a moment after it is told where to go, the same guard the
 * markdown preview uses and for the same reason: without it the page's own scroll would be
 * echoed back and the two would nudge each other forever.
 *
 * `dark` is whether the page opens turned dark; the controller puts the class on the root
 * before the first paint instead of waiting for the late message, so there is no white flash.
 */
function bridge(token: string, dark: boolean): string {
  return `<script>(function(){
  var TOKEN = ${JSON.stringify(token)};
  ${darkController(dark)}
  // A position we were told to take is not one the reader chose. Reporting it back would
  // drive the editor from our own write, and that echo would return as another write — the
  // page then fights the wheel. A window rather than one animation frame: the scroll event
  // this assignment produces can be dispatched after the frame callback that would have
  // cleared a flag.
  var silentUntil = 0;
  function max() {
    var d = document.scrollingElement || document.documentElement;
    return Math.max(0, d.scrollHeight - d.clientHeight);
  }
  function report() {
    if (Date.now() < silentUntil) return;
    var m = max();
    parent.postMessage({ t: "wrolp:ratio", ratio: m > 0 ? document.scrollingElement.scrollTop / m : 0, token: TOKEN }, "*");
  }
  addEventListener("scroll", report, { passive: true });
  addEventListener("message", function(e) {
    var d = e.data;
    if (!d) return;
    if (d.t === "wrolp:scroll") {
      var m = max();
      silentUntil = Date.now() + 120;
      (document.scrollingElement || document.documentElement).scrollTop = m * d.ratio;
    } else if (d.t === "wrolp:tail") {
      var el = document.getElementById("wrolp-tail");
      if (!el) { el = document.createElement("div"); el.id = "wrolp-tail"; document.body.appendChild(el); }
      el.style.height = Math.max(0, d.px) + "px";
    } else if (d.t === "wrolp:scrollbar") {
      // A theme or density change repaints the bar in place. Reloading the document to ship a
      // new stylesheet would drop the reader's place, which is more than a colour change asks.
      var skin = document.getElementById("wrolp-scrollbar");
      if (skin) skin.textContent = d.css;
    } else if (d.t === "wrolp:dark") {
      // The conversion is a sheet over the page: toggling it never reloads the document,
      // so the scroll position and the page's own script state stay put.
      if (d.on) startDark(); else stopDark();
    }
  });
  parent.postMessage({ t: "wrolp:ready", token: TOKEN }, "*");
  report();
})();</script>`
}

/**
 * Builds the document source.
 *
 * The order is the security property, not a style choice: the hardening script has to be
 * parsed and run before any script the page contains, and the `<base>` has to precede the
 * page's own markup for its relative URLs to resolve against the right place. The compat
 * script sits right after the hardening and still before the page, for the same reason: a
 * document that reads `localStorage` at the top of its first script must find the stand-in.
 *
 * Where those go depends on what the file already has. A real `.html` file opens with its own
 * doctype and `<html>`, and prepending a second document makes the parser discard the author's
 * structure — so the pieces are injected into the head it already has. That branch has to
 * carry the bridge too, not just the hardening: an earlier version injected only the hardening
 * there, and every full document silently came up with no scroll sync at all.
 *
 * A `<base>` the document declares itself is superseded, deliberately. Only the first one in
 * tree order applies, and ours is first, which is what makes a relative URL mean "next to this
 * file" rather than whatever the page last decided it meant.
 */
export function buildPreviewSource(
  html: string,
  path: string,
  baseHref: string,
  token: string,
  store: PreviewStore,
  skin: string,
  dark: boolean
): string {
  const injected =
    `<base href="${baseHref}">` +
    `<style id="wrolp-scrollbar">${skin}</style>` +
    `<style id="wrolp-dark">${DARK_PAGE_CSS}</style>` +
    HARDENING +
    compatScript(token, path, store) +
    bridge(token, dark)
  const headOpen = /<head(\s[^>]*)?>/i.exec(html)
  if (headOpen) {
    return (
      html.slice(0, headOpen.index + headOpen[0].length) +
      injected +
      html.slice(headOpen.index + headOpen[0].length)
    )
  }
  const htmlOpen = /<html(\s[^>]*)?>/i.exec(html)
  if (htmlOpen) {
    const at = htmlOpen.index + htmlOpen[0].length
    // No head of its own: give it one, so the pieces have a home that parses.
    return html.slice(0, at) + `<head>${injected}</head>` + html.slice(at)
  }
  return `<!doctype html><html><head><meta charset="utf-8">${injected}</head><body>${html}</body></html>`
}