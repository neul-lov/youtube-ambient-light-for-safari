// ==UserScript==
// @name         YouTube Ambient Light For Safari
// @namespace    https://github.com/neul-lov/youtube-ambient-light-for-safari
// @version      3.1.4
// @description  Ambient light (ambilight) for YouTube in Safari: the colors of the video glow around the player.
// @author       neul-lov
// @license      MIT
// @homepageURL  https://github.com/neul-lov/youtube-ambient-light-for-safari
// @supportURL   https://github.com/neul-lov/youtube-ambient-light-for-safari/issues
// @updateURL    https://raw.githubusercontent.com/neul-lov/youtube-ambient-light-for-safari/main/youtube-ambient-light-for-safari.user.js
// @downloadURL  https://raw.githubusercontent.com/neul-lov/youtube-ambient-light-for-safari/main/youtube-ambient-light-for-safari.user.js
// @match        https://www.youtube.com/*
// @run-at       document-end
// @noframes
// @grant        none
// @inject-into  content
// ==/UserScript==

(function () {
  "use strict";

  // The ring projection, spread fade and default values are adapted from
  // "Ambient light for YouTube" by Wessel Kroos (MIT): https://github.com/WesselKroos/youtube-ambilight

  if (window.__amblLoaded) return;
  window.__amblLoaded = true;

  // ───────────────────────── Settings ─────────────────────────
  // Defaults match the original extension, except Spread, which is wider here. The glow follows
  // every video frame (up to 60 a second); fewer updates save CPU but look choppy on fast scenes.
  const STORE_KEY = "ambl-settings-v3";
  const SETTINGS_REV = 3; // bumped when defaults change in a way that saved settings should follow
  const DEFAULTS = {
    enabled: true,
    blur: 30, // "Blur"
    edge: 12, // "Edge size": how much of the video edge is projected per ring
    spread: 100, // "Spread" (the original extension defaults to 17)
    fadeStart: 15, // "Spread fade start"
    fadeCurve: 35, // "Spread fade curve"
    brightness: 100,
    contrast: 100,
    saturation: 100,
    smoothing: 75, // "Smooth motion": blend frames so the glow spreads gently
    fps: 60, // update limit; the glow never updates faster than the video's own frames
    barDetection: false, // remove black bars (letterboxing) from the glow
    forceDark: true, // switch YouTube to the dark theme on watch pages
    headerTransparent: true, // transparent header while scrolled to the top
    searchClear: true, // let the glow show through the search bar (restored on hover)
    readability: 60, // text/icon halos, darker translucent boxes, dimmed header glow (0 = off)
    commentsGlow: 40, // strength of the light cast onto the comments (0 = off)
    webgl: true, // GPU acceleration
    webgpu: true, // use WebGPU when available (lighter than WebGL), else WebGL
    crossfade: true, // WebGPU only: fade each update in over the previous one, so 15 fps looks continuous
  };

  // Valid range of every numeric setting (also used by the sliders)
  const LIMITS = {
    blur: [0, 100],
    edge: [2, 50],
    spread: [0, 400],
    fadeStart: [-50, 100],
    fadeCurve: [1, 100],
    brightness: [0, 200],
    contrast: [0, 200],
    saturation: [0, 200],
    smoothing: [0, 95],
    fps: [10, 60],
    readability: [0, 100],
    commentsGlow: [0, 100],
  };

  let S = loadSettings();

  // localStorage is shared with YouTube's own scripts, so stored values are not trusted:
  // only known keys with the right type are taken, and numbers are clamped to their range
  // (they end up in shaders, CSS filters and divisions).
  function sanitize(raw) {
    const out = Object.assign({}, DEFAULTS);
    if (!raw || typeof raw !== "object") return out;
    for (const k of Object.keys(DEFAULTS)) {
      if (!Object.prototype.hasOwnProperty.call(raw, k)) continue;
      const v = raw[k];
      if (typeof DEFAULTS[k] === "boolean") {
        if (typeof v === "boolean") out[k] = v;
      } else if (typeof v === "number" && Number.isFinite(v)) {
        out[k] = clamp(v, LIMITS[k][0], LIMITS[k][1]);
      }
    }
    return out;
  }

  function loadSettings() {
    try {
      const saved = localStorage.getItem(STORE_KEY);
      if (saved) return sanitize(migrate(JSON.parse(saved)));
      // Migrate v2 settings but drop the old (narrow) spread value
      const old = JSON.parse(localStorage.getItem("ambl-settings-v2") || "{}");
      if (old && typeof old === "object") delete old.spread;
      return sanitize(old);
    } catch (e) {
      return Object.assign({}, DEFAULTS);
    }
  }

  // Saved settings that still hold an old default move to the new one; values the user changed
  // are kept. Rev 2: 30 fps / no smoothing → 15 fps / 75%. Rev 3: 15 fps → 60 fps.
  function migrate(raw) {
    if (!raw || typeof raw !== "object") return raw;
    const rev = raw.rev || 0;
    if (rev < 2) {
      if (raw.fps === 30) delete raw.fps;
      if (raw.smoothing === 0) delete raw.smoothing;
    }
    if (rev < 3 && raw.fps === 15) delete raw.fps;
    return raw;
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(Object.assign({ rev: SETTINGS_REV }, S)));
    } catch (e) {}
  }

  // ───────────────────────── Styles ─────────────────────────
  // YouTube enforces Trusted Types, so only textContent / DOM APIs are used (no innerHTML).
  const style = document.createElement("style");
  style.id = "ambl-style";
  style.textContent = `
    /* The glow lives in a page-sized container and is positioned in document coordinates,
       so it scrolls with the page on the compositor without any JavaScript per scroll frame. */
    html.ambl-on #content.ytd-app { position: relative; z-index: 0; }
    #ambl-root {
      position: absolute; left: 0; top: 0; z-index: -1;
      width: 100%; height: 100%; min-height: 100vh;
      overflow: hidden; pointer-events: none; user-select: none;
      contain: strict;
    }
    /* The canvas stays tiny; it is only scaled up with a CSS transform. */
    #ambl-root > canvas, #ambl-root > .ambl-glow {
      position: absolute; left: 0; top: 0; display: block;
      transform-origin: 0 0; -webkit-transform-origin: 0 0;
      opacity: 0; transition: opacity .4s ease;
      will-change: transform;
    }
    #ambl-root.ambl-ready > canvas, #ambl-root.ambl-ready > .ambl-glow { opacity: 1; }
    /* WebGPU: two stacked canvases; each update fades in over the previous one */
    #ambl-root .ambl-glow > canvas { position: absolute; left: 0; top: 0; width: 100%; height: 100%; display: block; }

    /* Page background: pure black in the dark theme */
    html.ambl-on[dark], html.ambl-on[dark] body, html.ambl-on[dark] ytd-app { background: #000 !important; }
    html.ambl-on:not([dark]), html.ambl-on:not([dark]) body, html.ambl-on:not([dark]) ytd-app { background: #fff !important; }

    /* Remove the backgrounds around the player */
    html.ambl-on ytd-watch-flexy #player-theater-container,
    html.ambl-on ytd-watch-flexy #player-wide-container,
    html.ambl-on ytd-watch-flexy #full-bleed-container,
    html.ambl-on ytd-watch-flexy #player-full-bleed-container,
    html.ambl-on ytd-watch-flexy #player,
    html.ambl-on ytd-watch-flexy #player-container,
    html.ambl-on ytd-watch-flexy #ytd-player,
    html.ambl-on ytd-watch-flexy ytd-player #container,
    html.ambl-on ytd-watch-flexy .html5-video-player,
    html.ambl-on ytd-watch-flexy .html5-main-video {
      background: none !important;
    }
    html.ambl-on ytd-watch-flexy #cinematics,
    html.ambl-on ytd-watch-flexy #cinematics-container,
    html.ambl-on #cinematics-full-bleed-container,
    html.ambl-on #frosted-glass {
      display: none !important;
    }

    /* Header: transparent while at the top, opaque once scrolled.
       The "at top" flag lives on <html> (ambl-top) because YouTube re-renders the header. */
    html.ambl-on.ambl-header-clear.ambl-top ytd-masthead,
    html.ambl-on.ambl-header-clear.ambl-top #background.ytd-masthead {
      background: none !important;
    }
    html.ambl-on.ambl-header-clear.ambl-top #voice-search-button { background: transparent !important; }
    html.ambl-on #masthead-container.ytd-app::after { display: none !important; }
    /* YouTube sometimes paints the header background on other layers. The script marks any
       header-wide layer that has a background with data-ambl-hdr, and clears it at the top. */
    html.ambl-on #masthead-container [data-ambl-hdr],
    html.ambl-on #masthead-container[data-ambl-hdr] {
      transition: background-color .3s ease !important;
    }
    html.ambl-on.ambl-header-clear.ambl-top #masthead-container [data-ambl-hdr],
    html.ambl-on.ambl-header-clear.ambl-top #masthead-container[data-ambl-hdr] {
      background-color: transparent !important;
      background-image: none !important;
      backdrop-filter: none !important;
      -webkit-backdrop-filter: none !important;
    }
    /* YouTube's frosted header (blur 48px) would be re-blurred every frame over the moving glow */
    html.ambl-on #background.ytd-masthead { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }
    html.ambl-on[dark]:not(.ambl-top) ytd-masthead,
    html.ambl-on[dark]:not(.ambl-header-clear) ytd-masthead { background: rgb(15,15,15) !important; }
    html.ambl-on:not([dark]):not(.ambl-top) ytd-masthead,
    html.ambl-on:not([dark]):not(.ambl-header-clear) ytd-masthead { background: #fff !important; }

    /* Search bar: the script marks every element with a background (data-ambl-clear), so this
       works with whichever search bar design YouTube serves. At rest the glow shows through;
       on hover or while typing the original colors fade back in. */
    html.ambl-on #masthead-container [data-ambl-clear] {
      transition: background-color .6s ease, border-color .6s ease, box-shadow .6s ease !important;
    }
    /* The suggestion list must be readable immediately, so it skips the transition */
    html.ambl-on #masthead-container :is(yt-searchbox, ytd-searchbox):focus-within [data-ambl-clear][class*="Suggestion"] {
      transition: none !important;
    }
    html.ambl-on.ambl-search-clear #masthead-container :is(yt-searchbox, ytd-searchbox, #voice-search-button):not(:hover):not(:focus-within) [data-ambl-clear],
    html.ambl-on.ambl-search-clear #masthead-container :is(yt-searchbox, ytd-searchbox, #voice-search-button)[data-ambl-clear]:not(:hover):not(:focus-within) {
      background-color: var(--ambl-search-bg, transparent) !important;
      box-shadow: none !important;
    }
    html.ambl-on.ambl-search-clear[dark] #masthead-container :is(yt-searchbox, ytd-searchbox, #voice-search-button):not(:hover):not(:focus-within) [data-ambl-clear],
    html.ambl-on.ambl-search-clear[dark] #masthead-container :is(yt-searchbox, ytd-searchbox, #voice-search-button)[data-ambl-clear]:not(:hover):not(:focus-within) {
      border-color: rgba(255,255,255,.18) !important;
    }
    html.ambl-on.ambl-search-clear:not([dark]) #masthead-container :is(yt-searchbox, ytd-searchbox, #voice-search-button):not(:hover):not(:focus-within) [data-ambl-clear],
    html.ambl-on.ambl-search-clear:not([dark]) #masthead-container :is(yt-searchbox, ytd-searchbox, #voice-search-button)[data-ambl-clear]:not(:hover):not(:focus-within) {
      border-color: rgba(0,0,0,.15) !important;
    }

    /* ── Readability boost ──
       Bright glows wash out white text and icons. The --ambl-* values below are computed
       by the script from the "Readability boost" setting. */

    /* Buttons, description, chips and playlist boxes: dark translucent (glow still shows) */
    html.ambl-on ytd-watch-flexy #primary #description.ytd-watch-metadata,
    html.ambl-on ytd-watch-flexy :is(#below, #secondary, #panels) :is([class*="yt-spec-button-shape-next--tonal"], [class*="ytSpecButtonShapeNextTonal"]):not(:hover):not(:focus),
    html.ambl-on ytd-watch-flexy yt-chip-cloud-chip-renderer:not([selected]) .ytChipShapeChip,
    html.ambl-on ytd-watch-flexy ytd-engagement-panel-section-list-renderer,
    html.ambl-on ytd-watch-flexy .header.ytd-playlist-panel-renderer,
    html.ambl-on ytd-watch-flexy ytd-playlist-panel-video-renderer:is([selected], :hover:not(.dragging)),
    html.ambl-on.ambl-header-clear.ambl-top #masthead-container :is([class*="yt-spec-button-shape-next--tonal"], [class*="ytSpecButtonShapeNextTonal"]):not(:hover):not(:focus) {
      background: var(--ambl-box) !important;
    }
    html.ambl-on ytd-watch-flexy yt-chip-cloud-renderer,
    html.ambl-on ytd-watch-flexy ytd-playlist-panel-renderer:not([within-miniplayer])
      :is(#container.ytd-playlist-panel-renderer, #items.ytd-playlist-panel-renderer, .playlist-items.ytd-playlist-panel-renderer),
    html.ambl-on ytd-watch-flexy ytd-live-chat-frame {
      background: none !important;
    }
    /* Panels beside the player (comments, description, chat...): the script marks their opaque
       layers, so the glow beside the player shines into them. Comments under the video get the wash. */
    html.ambl-on [data-ambl-panel-root] {
      background: var(--ambl-box) !important;
      backdrop-filter: none !important;
      -webkit-backdrop-filter: none !important;
    }
    html.ambl-on [data-ambl-panel] {
      background-color: transparent !important;
      background-image: none !important;
      backdrop-filter: none !important;
      -webkit-backdrop-filter: none !important;
    }

    /* Text: a dark halo. text-shadow is inherited, so it is set on large containers, plus on
       buttons and inputs where the browser's default style turns it off */
    html.ambl-on.ambl-read ytd-watch-flexy :is(#below, #secondary, #panels, #playlist, #chat-container),
    html.ambl-on.ambl-read [data-ambl-panel-root],
    html.ambl-on.ambl-read ytd-watch-flexy :is(#below, #secondary, #panels, #playlist) :is(button, input, textarea),
    html.ambl-on.ambl-read #masthead-container,
    html.ambl-on.ambl-read #masthead-container :is(button, input) {
      text-shadow: var(--ambl-text-shadow) !important;
    }
    /* Icons: the same halo as a drop-shadow */
    html.ambl-on.ambl-read ytd-watch-flexy :is(#below, #secondary, #panels, #playlist) yt-icon,
    html.ambl-on.ambl-read [data-ambl-panel-root] yt-icon,
    html.ambl-on.ambl-read #masthead-container yt-icon {
      filter: var(--ambl-icon-filter) !important;
    }
    /* Brighter secondary text (subscriber count, views, channel names, hashtags...).
       YouTube sets these colors through obfuscated variables, so the elements are targeted directly. */
    html.ambl-on.ambl-read[dark] ytd-watch-flexy :is(#below, #secondary, #panels, #playlist)
      :is(#owner-sub-count, #metadata-line, #byline-container, #channel-name, #video-info, #text.ytd-metadata-line-renderer,
          ytd-video-meta-block, ytd-watch-info-text, #info.ytd-watch-info-text, #publisher-container,
          [class*="etadataText"], [class*="etadata-text"], [class*="etadataRow"], [class*="etadata-row"]) {
      color: rgba(255,255,255,.88) !important;
    }
    html.ambl-on.ambl-read:not([dark]) ytd-watch-flexy :is(#below, #secondary, #panels, #playlist)
      :is(#owner-sub-count, #metadata-line, #byline-container, #channel-name, #video-info, #text.ytd-metadata-line-renderer,
          ytd-video-meta-block, ytd-watch-info-text, #info.ytd-watch-info-text, #publisher-container,
          [class*="etadataText"], [class*="etadata-text"], [class*="etadataRow"], [class*="etadata-row"]) {
      color: rgba(0,0,0,.82) !important;
    }
    html.ambl-on.ambl-read[dark] #masthead-container #country-code { color: rgba(255,255,255,.75) !important; }
    html.ambl-on.ambl-read[dark] #masthead-container input::placeholder { color: rgba(255,255,255,.8) !important; }
    html.ambl-on.ambl-read[dark] #masthead-container input::-webkit-input-placeholder { color: rgba(255,255,255,.8) !important; }
    html.ambl-on.ambl-read:not([dark]) #masthead-container input::placeholder { color: rgba(0,0,0,.7) !important; }
    html.ambl-on.ambl-read:not([dark]) #masthead-container input::-webkit-input-placeholder { color: rgba(0,0,0,.7) !important; }
    /* Header at the top: dim the glow behind it a little */
    html.ambl-on.ambl-read.ambl-header-clear.ambl-top #masthead-container::before {
      content: ""; position: absolute; inset: 0; z-index: -1; pointer-events: none;
      background: linear-gradient(to bottom, var(--ambl-head-dim), transparent);
    }

    #ambl-btn { display: inline-flex !important; align-items: center; justify-content: center; }
    #ambl-btn svg { width: 24px; height: 24px; }
    #ambl-btn.ambl-off svg { opacity: .45; }

    #ambl-panel {
      position: absolute; right: 12px; bottom: 60px; z-index: 80;
      width: 280px; box-sizing: border-box; padding: 12px 14px;
      max-height: calc(100% - 72px); overflow-y: auto; overscroll-behavior: contain;
      background: rgba(28, 28, 28, .95);
      border-radius: 12px; color: #fff;
      font: 13px/1.4 "YouTube Sans", Roboto, -apple-system, sans-serif;
      display: none; text-align: left; cursor: default;
    }
    #ambl-panel.ambl-open { display: block; }
    #ambl-panel .ambl-title { font-weight: 600; font-size: 14px; margin-bottom: 4px; }
    #ambl-panel .ambl-section { margin: 12px 0 2px; font-size: 11px; letter-spacing: .04em; opacity: .55; }
    #ambl-panel .ambl-row { margin: 6px 0; }
    #ambl-panel .ambl-label { display: flex; justify-content: space-between; opacity: .9; }
    #ambl-panel input[type=range] { width: 100%; margin: 3px 0 0; accent-color: #f00; }
    #ambl-panel .ambl-check { display: flex; align-items: center; gap: 8px; margin: 6px 0; cursor: pointer; }
    #ambl-panel .ambl-check input { margin: 0; accent-color: #f00; }
    #ambl-panel .ambl-reset {
      margin-top: 8px; background: rgba(255,255,255,.12); color: #fff; border: 0;
      border-radius: 8px; padding: 6px 10px; font: inherit; cursor: pointer;
    }
    #ambl-panel .ambl-reset:hover { background: rgba(255,255,255,.2); }
    #ambl-panel .ambl-hint { opacity: .55; font-size: 11px; margin-top: 6px; }
  `;
  (document.head || document.documentElement).appendChild(style);

  // ───────────────────────── State ─────────────────────────
  const root = document.documentElement;
  const DET_W = 64; // resolution used for black bar detection
  const DET_H = 36;
  let video = null;
  let content = null;
  let player = null;
  let box = null; // #ambl-root
  let renderer = null;
  let geo = null;
  let lastRect = "";
  let running = false;
  let frameReq = 0;
  let sleepTimer = 0;
  let usingRVFC = false;
  let lastDraw = 0;
  let lastDetect = 0;
  let needFull = true;
  let drawing = false;
  let redrawQueued = false;
  let costAvg = 0;
  let crop = { t: 0, b: 0, l: 0, r: 0 };
  let resizeObs = null;
  let styleObs = null;
  let viewObs = null;
  let inView = true;
  let forcedDark = false;

  // Comments glow: a tiny canvas stretched over the comments section, colored from the video
  const WASH_W = 16; // color samples across the video
  const WASH_ROWS = 4; // sample rows (the bottom of the video counts most)
  const WASH_MS = 100; // color update interval (needs a GPU readback, so not every frame)
  let wash = null; // { canvas, ctx, img, rows, target }
  let washObs = null;
  let washInView = false;
  let washSnap = true;
  let lastWash = 0;
  const washCol = new Float32Array(WASH_W * 3);

  const VIDEO_EVENTS = {
    play: () => restartLoop(),
    pause: () => trimRenderer(),
    seeked: () => {
      needFull = true;
      drawNow();
    },
    loadeddata: () => {
      needFull = true;
      resetCrop();
      drawNow();
    },
    emptied: () => {
      needFull = true;
      resetCrop();
    },
    // A paused video gets no frame callbacks, so a first frame that was skipped is drawn here
    canplay: () => {
      if (box && !box.classList.contains("ambl-ready")) drawNow();
    },
    resize: () => layout(),
  };

  // ───────────────────────── Renderer: WebGL ─────────────────────────
  // 1) video -> small buffer (cropped, downscaled in two steps for large videos, optional frame blending)
  // 2) "edge ring" projection + spread fade, as in the original extension
  // 3) separable Gaussian blur + brightness / contrast / saturation
  // Everything stays on the GPU, so 4K frames are never copied to the CPU.
  const VS = "attribute vec2 p;varying vec2 uv;void main(){uv=p*.5+.5;gl_Position=vec4(p,0.,1.);}";

  const FS_SAMPLE = `precision highp float;
    varying vec2 uv;
    uniform sampler2D tex;
    uniform vec4 src; // source rect (x, y, w, h), y pointing down
    uniform vec2 tap; // sample spacing
    uniform float flip; // 1: flip video rows (top = 0) into GL orientation
    void main() {
      vec2 c = vec2(uv.x, mix(uv.y, 1.0 - uv.y, flip));
      vec2 b = src.xy + c * src.zw;
      vec2 lo = src.xy, hi = src.xy + src.zw;
      vec3 sum = vec3(0.0);
      for (int i = 0; i < 4; i++)
        for (int j = 0; j < 4; j++)
          sum += texture2D(tex, clamp(b + (vec2(float(i), float(j)) - 1.5) * tap, lo, hi)).rgb;
      gl_FragColor = vec4(sum / 16.0, 1.0);
    }`;

  // Port of multiTexture() from the original projector-webgl.js and the fade from projector-shadow.js
  const FS_PROJECT = `precision highp float;
    varying vec2 uv;
    uniform sampler2D tex;
    uniform vec4 area;    // projected area (video + margin) inside the canvas
    uniform vec2 scale;   // scale of the outermost ring
    uniform vec2 stp;     // scale increase per ring
    uniform float maxRing;
    uniform vec2 marg;    // margin size inside the projected area
    uniform vec2 fade;    // x: fade start, y: curve exponent
    float vis(float d, float m) {
      if (m <= 0.0) return d <= 0.0 ? 1.0 : 0.0;
      float u = clamp((1.0 - d / m) / (1.0 - fade.x), 0.0, 1.0);
      return 1.0 - pow(1.0 - u, fade.y);
    }
    void main() {
      vec2 f = (uv - area.xy) / area.zw;
      if (f.x < 0.0 || f.y < 0.0 || f.x > 1.0 || f.y > 1.0) { gl_FragColor = vec4(0.0); return; }
      vec2 dir = ceil(f * 2.0) - 1.0;
      vec2 iuv = ((dir - f) * scale) / ((dir - 0.5) * stp);
      float i = min(floor(min(iuv.x, iuv.y)), maxRing);
      vec2 s = (f - 0.5) * (scale / max(scale - stp * i, vec2(0.05))) + 0.5;
      vec3 c = texture2D(tex, s).rgb;
      vec2 d = max(marg - f, f - (1.0 - marg));
      float a = vis(d.x, marg.x) * vis(d.y, marg.y);
      gl_FragColor = vec4(c * a, a);
    }`;

  const BLUR_BODY = `
    vec4 sum = vec4(0.0); float ws = 0.0;
    for (int i = -12; i <= 12; i++) {
      float x = float(i);
      float w = exp(-0.5 * x * x / (sigma * sigma));
      sum += texture2D(tex, uv + dir * x) * w; ws += w;
    }
    sum /= ws;`;

  const FS_BLUR = `precision highp float;
    varying vec2 uv;
    uniform sampler2D tex;
    uniform vec2 dir;
    uniform float sigma;
    void main() {${BLUR_BODY}
      gl_FragColor = sum;
    }`;

  const FS_FINAL = `precision highp float;
    varying vec2 uv;
    uniform sampler2D tex;
    uniform vec2 dir;
    uniform float sigma;
    uniform vec3 adj; // brightness, contrast, saturation
    void main() {${BLUR_BODY}
      float a = sum.a;
      vec3 c = a > 0.0001 ? sum.rgb / a : vec3(0.0);
      c = (c - 0.5) * adj.y + 0.5;
      c *= adj.x;
      c = mix(vec3(dot(c, vec3(0.2126, 0.7152, 0.0722))), c, adj.z);
      gl_FragColor = vec4(clamp(c, 0.0, 1.0) * a, a);
    }`;

  function createGLRenderer() {
    const canvas = document.createElement("canvas");
    const opts = {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: "low-power",
    };
    let gl = canvas.getContext("webgl2", opts);
    const isGL2 = !!gl;
    if (!gl) gl = canvas.getContext("webgl", opts);
    if (!gl) return null;

    let progs = null;
    let vtex = null;
    let mid = null; // intermediate buffer for the two-step downscale of large videos
    let src = null; // downscaled video + frame blending
    let proj = null;
    let tmp = null;
    let det = null;
    let washT = null;
    let floatOK = false;
    let srcFloat = false;
    let sw = 0, sh = 0, mw = 0, mh = 0, bw = 0, bh = 0;
    let lost = false;
    const detBuf = new Uint8Array(DET_W * DET_H * 4);
    const washBuf = new Uint8Array(WASH_W * WASH_ROWS * 4);

    function makeTex() {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    }

    function makeTarget(w, h, useFloat) {
      const tex = makeTex();
      if (useFloat) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (!ok) {
        gl.deleteFramebuffer(fb);
        gl.deleteTexture(tex);
        return null;
      }
      return { tex, fb };
    }

    function freeTarget(t) {
      if (!t) return;
      gl.deleteFramebuffer(t.fb);
      gl.deleteTexture(t.tex);
    }

    function program(fs) {
      const shader = (type, text) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, text);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
        return s;
      };
      const p = gl.createProgram();
      gl.attachShader(p, shader(gl.VERTEX_SHADER, VS));
      gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fs));
      gl.bindAttribLocation(p, 0, "p");
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      const u = {};
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < n; i++) {
        const name = gl.getActiveUniform(p, i).name;
        u[name] = gl.getUniformLocation(p, name);
      }
      return { p, u };
    }

    function init() {
      progs = {
        sample: program(FS_SAMPLE),
        project: program(FS_PROJECT),
        blur: program(FS_BLUR),
        final: program(FS_FINAL),
      };
      const vbuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vbuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      vtex = makeTex();
      // Half-float buffer: small blend steps do not get stuck short of the target color
      floatOK = isGL2 && !!(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"));
      det = makeTarget(DET_W, DET_H, false);
      washT = makeTarget(WASH_W, WASH_ROWS, false);
      mid = src = proj = tmp = null;
      sw = sh = mw = mh = bw = bh = 0;
    }

    function run(prog, target, w, h, tex, uniforms) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fb : null);
      gl.viewport(0, 0, w, h);
      gl.useProgram(prog.p);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(prog.u.tex, 0);
      for (const k in uniforms) {
        const loc = prog.u[k];
        if (!loc) continue;
        const v = uniforms[k];
        if (typeof v === "number") gl.uniform1f(loc, v);
        else if (v.length === 2) gl.uniform2fv(loc, v);
        else if (v.length === 3) gl.uniform3fv(loc, v);
        else gl.uniform4fv(loc, v);
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      lost = true;
    });
    canvas.addEventListener("webglcontextrestored", () => {
      lost = false;
      init();
      geo = null;
      lastRect = "";
      layout();
      needFull = true;
      queueRedraw();
    });

    init();

    return {
      kind: isGL2 ? "WebGL2" : "WebGL",
      canvas,
      cssFilter: false,

      setGeometry(g) {
        if (lost) return false;
        let resized = false;
        if (g.sw !== sw || g.sh !== sh || !src) {
          sw = g.sw;
          sh = g.sh;
          freeTarget(src);
          src = floatOK ? makeTarget(sw, sh, true) : null;
          srcFloat = !!src;
          if (!src) src = makeTarget(sw, sh, false);
          resized = true;
        }
        if (g.mw !== mw || g.mh !== mh) {
          mw = g.mw;
          mh = g.mh;
          freeTarget(mid);
          mid = mw ? makeTarget(mw, mh, false) : null;
        }
        if (g.bw !== bw || g.bh !== bh || !proj) {
          bw = g.bw;
          bh = g.bh;
          canvas.width = bw;
          canvas.height = bh;
          freeTarget(proj);
          freeTarget(tmp);
          proj = makeTarget(bw, bh, false);
          tmp = makeTarget(bw, bh, false);
          resized = true;
        }
        return resized;
      },

      upload(v) {
        if (lost || !src || gl.isContextLost()) return false;
        gl.bindTexture(gl.TEXTURE_2D, vtex);
        try {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
        } catch (e) {
          return false;
        }
        return true;
      },

      // Nothing will be drawn for a while (paused, tab hidden, scrolled away): drop the full-size
      // copy of the video frame (about 33 MB at 4K) that upload() made. The next upload makes it
      // again; the small downscale/blur targets stay.
      trim() {
        if (!vtex || drawing || lost || gl.isContextLost()) return;
        gl.deleteTexture(vtex);
        vtex = makeTex();
      },

      detect() {
        if (!det) return null;
        run(progs.sample, det, DET_W, DET_H, vtex, {
          src: [0, 0, 1, 1],
          tap: [1 / DET_W / 4, 1 / DET_H / 4],
          flip: 1,
        });
        gl.readPixels(0, 0, DET_W, DET_H, gl.RGBA, gl.UNSIGNED_BYTE, detBuf);
        return { data: detBuf, flipY: true };
      },

      // Average colors of the (cropped, smoothed) video in a WASH_W x WASH_ROWS grid
      sampleWash() {
        if (lost || !washT || !src) return null;
        run(progs.sample, washT, WASH_W, WASH_ROWS, src.tex, {
          src: [0, 0, 1, 1],
          tap: [1 / WASH_W / 4, 1 / WASH_ROWS / 4],
          flip: 0,
        });
        gl.readPixels(0, 0, WASH_W, WASH_ROWS, gl.RGBA, gl.UNSIGNED_BYTE, washBuf);
        return { data: washBuf, flipY: true };
      },

      accumulate(a) {
        const c = [crop.l, crop.t, 1 - crop.l - crop.r, 1 - crop.t - crop.b];
        let tex = vtex;
        let rect = c;
        let flip = 1;
        let tw = sw;
        let th = sh;
        if (mid) {
          run(progs.sample, mid, mw, mh, vtex, { src: c, tap: [c[2] / mw / 4, c[3] / mh / 4], flip: 1 });
          tex = mid.tex;
          rect = [0, 0, 1, 1];
          flip = 0;
        }
        if (a < 1) {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
          gl.blendColor(0, 0, 0, srcFloat ? a : Math.max(a, 0.06));
        }
        run(progs.sample, src, tw, th, tex, { src: rect, tap: [rect[2] / tw / 4, rect[3] / th / 4], flip });
        gl.disable(gl.BLEND);
      },

      post() {
        if (lost || !src || !proj || !tmp || !geo) return;
        run(progs.project, proj, bw, bh, src.tex, {
          area: geo.area,
          scale: geo.scale,
          stp: geo.step,
          maxRing: geo.maxRing,
          marg: geo.marg,
          fade: geo.fade,
        });
        // Space the 25 taps so they cover ±3σ
        const s = Math.max(0.5, geo.sigma);
        const step = Math.max(1, s / 4);
        const sigma = s / step;
        run(progs.blur, tmp, bw, bh, proj.tex, { dir: [step / bw, 0], sigma });
        run(progs.final, null, bw, bh, tmp.tex, {
          dir: [0, step / bh],
          sigma,
          adj: [S.brightness / 100, S.contrast / 100, S.saturation / 100],
        });
      },

      destroy() {
        const ext = gl.getExtension("WEBGL_lose_context");
        if (ext) ext.loseContext();
        canvas.remove();
        canvas.width = canvas.height = 0; // Safari frees a canvas's memory only on GC otherwise
      },
    };
  }

  // ───────────────────────── Renderer: Canvas2D (fallback) ─────────────────────────
  // Without WebGL: stretch the video over the margin and apply a CSS blur at the small size
  function create2DRenderer() {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { alpha: false });
    const dc = document.createElement("canvas");
    dc.width = DET_W;
    dc.height = DET_H;
    const dctx = dc.getContext("2d", { willReadFrequently: true });
    const wc = document.createElement("canvas");
    wc.width = WASH_W;
    wc.height = WASH_ROWS;
    const wctx = wc.getContext("2d", { willReadFrequently: true });

    return {
      kind: "Canvas2D",
      canvas,
      cssFilter: true,

      setGeometry(g) {
        if (canvas.width === g.bw && canvas.height === g.bh) return false;
        canvas.width = g.bw;
        canvas.height = g.bh;
        return true;
      },

      upload(v) {
        return !!v;
      },

      detect() {
        try {
          dctx.drawImage(video, 0, 0, DET_W, DET_H);
          return { data: dctx.getImageData(0, 0, DET_W, DET_H).data, flipY: false };
        } catch (e) {
          return null;
        }
      },

      // The canvas holds the cropped (and blended) video, so it is the source here
      sampleWash() {
        if (!canvas.width) return null;
        try {
          wctx.drawImage(canvas, 0, 0, WASH_W, WASH_ROWS);
          return { data: wctx.getImageData(0, 0, WASH_W, WASH_ROWS).data, flipY: false };
        } catch (e) {
          return null;
        }
      },

      accumulate(a) {
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        ctx.globalAlpha = a < 1 ? Math.max(a, 0.06) : 1;
        try {
          ctx.drawImage(
            video,
            vw * crop.l,
            vh * crop.t,
            vw * (1 - crop.l - crop.r),
            vh * (1 - crop.t - crop.b),
            0,
            0,
            canvas.width,
            canvas.height
          );
        } catch (e) {}
        ctx.globalAlpha = 1;
      },

      post() {},

      destroy() {
        canvas.remove();
        for (const c of [canvas, dc, wc]) c.width = c.height = 0; // free now, not on GC
      },
    };
  }

  // ───────────────────────── Renderer: WebGPU ─────────────────────────
  // The same passes as the WebGL renderer, with three differences:
  // - The video frame is sampled straight from the decoder's output (importExternalTexture of a
  //   VideoFrame), so a full-size copy of every frame is not needed. Videos that Safari can't hand
  //   over that way are detected and copied instead (see "Reading the video frame" below).
  // - Readbacks (black bars, comments glow) are asynchronous and never stall the GPU. Their result
  //   is one update behind, which nothing here notices.
  // - The result goes into one of two stacked canvases, and each update fades in over the previous
  //   one on the compositor ("crossfade"), so 15 updates a second look continuous. The glow is
  //   composited over the page background in the shader, which makes both canvases opaque; fading
  //   one opaque canvas over another is an exact blend, without the brighter edges that fading
  //   translucent layers would show.
  const WGSL_VS = `
struct VOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
  var p = array<vec2f, 4>(vec2f(-1., -1.), vec2f(1., -1.), vec2f(-1., 1.), vec2f(1., 1.));
  var o: VOut;
  o.pos = vec4f(p[i], 0., 1.);
  o.uv = vec2f(p[i].x * .5 + .5, .5 - p[i].y * .5); // y down, like the video and all textures
  return o;
}`;

  // 4x4 taps of a source rect (x, y, w, h), like FS_SAMPLE
  const wgslSample = (external) => WGSL_VS + `
struct U { src: vec4f, tap: vec4f };
@group(0) @binding(0) var smp: sampler;
@group(0) @binding(1) var tex: ${external ? "texture_external" : "texture_2d<f32>"};
@group(0) @binding(2) var<uniform> u: U;
fn fetch(c: vec2f) -> vec3f {
  return ${external ? "textureSampleBaseClampToEdge(tex, smp, c)" : "textureSampleLevel(tex, smp, c, 0.)"}.rgb;
}
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let lo = u.src.xy;
  let hi = u.src.xy + u.src.zw;
  let b = lo + in.uv * u.src.zw;
  var sum = vec3f(0.);
  for (var i = 0; i < 4; i++) {
    for (var j = 0; j < 4; j++) {
      sum += fetch(clamp(b + (vec2f(f32(i), f32(j)) - 1.5) * u.tap.xy, lo, hi));
    }
  }
  return vec4f(sum / 16., 1.);
}`;

  // Port of FS_PROJECT (edge rings + spread fade)
  const WGSL_PROJECT = WGSL_VS + `
struct U { area: vec4f, scale: vec2f, stp: vec2f, marg: vec2f, fade: vec2f, maxRing: f32 };
@group(0) @binding(0) var smp: sampler;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> u: U;
fn vis(d: f32, m: f32) -> f32 {
  if (m <= 0.) { return select(0., 1., d <= 0.); }
  let x = clamp((1. - d / m) / (1. - u.fade.x), 0., 1.);
  return 1. - pow(1. - x, u.fade.y);
}
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let f = (in.uv - u.area.xy) / u.area.zw;
  if (any(f < vec2f(0.)) || any(f > vec2f(1.))) { return vec4f(0.); }
  let dir = ceil(f * 2.) - 1.;
  let iuv = ((dir - f) * u.scale) / ((dir - .5) * u.stp);
  let i = min(floor(min(iuv.x, iuv.y)), u.maxRing);
  let s = (f - .5) * (u.scale / max(u.scale - u.stp * i, vec2f(.05))) + .5;
  let c = textureSampleLevel(tex, smp, s, 0.).rgb;
  let d = max(u.marg - f, f - (1. - u.marg));
  let a = vis(d.x, u.marg.x) * vis(d.y, u.marg.y);
  return vec4f(c * a, a);
}`;

  // Separable Gaussian blur; the final pass also applies brightness / contrast / saturation and
  // composites over the page background (bg), so the canvas is opaque
  const wgslBlur = (final) => WGSL_VS + `
struct U { dir: vec2f, sigma: f32, pad: f32, adj: vec4f, bg: vec4f };
@group(0) @binding(0) var smp: sampler;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> u: U;
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  var sum = vec4f(0.);
  var ws = 0.;
  for (var i = -12; i <= 12; i++) {
    let x = f32(i);
    let w = exp(-.5 * x * x / (u.sigma * u.sigma));
    sum += textureSampleLevel(tex, smp, in.uv + u.dir * x, 0.) * w;
    ws += w;
  }
  sum = sum / ws;
  ${final ? `let a = sum.a;
  var c = select(vec3f(0.), sum.rgb / a, a > .0001);
  c = (c - .5) * u.adj.y + .5;
  c *= u.adj.x;
  c = mix(vec3f(dot(c, vec3f(.2126, .7152, .0722))), c, u.adj.z);
  return vec4f(clamp(c, vec3f(0.), vec3f(1.)) * a + u.bg.rgb * (1. - a), 1.);` : "return sum;"}
}`;

  let gpuDisabled = false; // set after a WebGPU error: WebGL is used for the rest of the page
  let gpuLosses = 0;

  async function createGPURenderer() {
    if (!navigator.gpu) return null;
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "low-power" });
    if (!adapter) return null;
    const device = await adapter.requestDevice();
    const format = navigator.gpu.getPreferredCanvasFormat();
    let destroyed = false;
    let lost = false;

    const fail = (why) => {
      if (destroyed || lost) return;
      lost = true;
      console.warn("[Ambient Light] WebGPU stopped working; switching renderers.", why);
      setTimeout(rebuildRenderer);
    };
    // Also resolves when the device is destroyed on purpose (renderer rebuilt), which is not a loss.
    // Only the local flag tells the two apart: Safari may report a real loss as "destroyed" too.
    device.lost.then((info) => {
      if (destroyed) return;
      gpuLosses++;
      fail(info && info.message);
    });
    device.addEventListener("uncapturederror", (e) => {
      if (destroyed) return;
      gpuDisabled = true;
      fail(e.error && e.error.message);
    });

    const wrap = document.createElement("div");
    wrap.className = "ambl-glow";
    const cv = [0, 1].map(() => wrap.appendChild(document.createElement("canvas")));
    const ctx = cv.map((c) => {
      const x = c.getContext("webgpu");
      x.configure({ device, format, alphaMode: "opaque" });
      return x;
    });

    device.pushErrorScope("validation");
    const mod = (code) => device.createShaderModule({ code });
    const pipe = (m, fmt, blend) =>
      device.createRenderPipeline({
        layout: "auto",
        vertex: { module: m, entryPoint: "vs" },
        fragment: { module: m, entryPoint: "fs", targets: [{ format: fmt, blend }] },
        primitive: { topology: "triangle-strip" },
      });
    // Frame blending: new = frame * a + previous * (1 - a), with a passed as the blend constant
    const BLEND = {
      color: { srcFactor: "constant", dstFactor: "one-minus-constant" },
      alpha: { srcFactor: "constant", dstFactor: "one-minus-constant" },
    };
    const mExt = mod(wgslSample(true));
    const mTex = mod(wgslSample(false));
    const P = {
      ext8: pipe(mExt, "rgba8unorm"), // video → downscale buffer / bar detection
      extSrc: pipe(mExt, "rgba16float", BLEND), // video → blended buffer
      midSrc: pipe(mTex, "rgba16float", BLEND), // downscale buffer → blended buffer
      tex8: pipe(mTex, "rgba8unorm"), // texture → 8-bit buffer (comments glow colors, copied frames)
      project: pipe(mod(WGSL_PROJECT), "rgba8unorm"),
      blur: pipe(mod(wgslBlur(false)), "rgba8unorm"),
      final: pipe(mod(wgslBlur(true)), format),
    };
    const err = await device.popErrorScope();
    if (err) {
      destroyed = true;
      device.destroy();
      throw new Error(err.message);
    }

    const smp = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    const ubuf = (size) => device.createBuffer({ size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const U = { mid: ubuf(32), src: ubuf(32), det: ubuf(32), chk: ubuf(32), wash: ubuf(32), project: ubuf(64), blur: ubuf(48), final: ubuf(48) };
    // Every WebGPU object made per update (views, layouts, bind groups, descriptors) lives on in
    // Safari's page process until garbage collection, which these small objects hardly trigger: at
    // 60 updates a second that piled up as about 1 MB/s of memory. So everything that can be
    // reused is: uniforms are written only when they change, views, layouts and descriptors are
    // made once. What remains per update is what WebGPU needs: the frame (VideoFrame + external
    // texture with its bind group), one command encoder, the passes and the canvas texture view.
    const uniforms = new Map(); // buffer → last values written
    const put = (b, values) => {
      let last = uniforms.get(b);
      if (!last) uniforms.set(b, (last = new Float32Array(b.size / 4)));
      let changed = false;
      for (let i = 0; i < values.length; i++) {
        const v = Math.fround(values[i]);
        if (last[i] !== v) {
          last[i] = v;
          changed = true;
        }
      }
      if (changed) device.queue.writeBuffer(b, 0, last);
    };
    const target = (w, h, fmt = "rgba8unorm", usage = 0) =>
      device.createTexture({ size: [w, h], format: fmt, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | usage });
    const views = new WeakMap();
    const viewOf = (tex) => {
      let v = views.get(tex);
      if (!v) views.set(tex, (v = tex.createView()));
      return v;
    };
    const layouts = new Map();
    const layoutOf = (pipeline) => {
      let l = layouts.get(pipeline);
      if (!l) layouts.set(pipeline, (l = pipeline.getBindGroupLayout(0)));
      return l;
    };
    const group = (pipeline, resource, buffer) =>
      device.createBindGroup({
        layout: layoutOf(pipeline),
        entries: [{ binding: 0, resource: smp }, { binding: 1, resource }, { binding: 2, resource: { buffer } }],
      });
    const attachment = { view: null, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] };
    const passDesc = { colorAttachments: [attachment] };
    const blendColor = [0, 0, 0, 0];
    const pass = (enc, view, pipeline, bindGroup, blend) => {
      attachment.view = view;
      attachment.loadOp = blend === undefined ? "clear" : "load";
      const rp = enc.beginRenderPass(passDesc);
      attachment.view = null;
      rp.setPipeline(pipeline);
      rp.setBindGroup(0, bindGroup);
      if (blend !== undefined) {
        blendColor.fill(blend);
        rp.setBlendConstant(blendColor);
      }
      rp.draw(4);
      rp.end();
    };

    // Asynchronous readback: copy now, map later, hand out the previous result
    const readback = (tex, w, h) => {
      const bytesPerRow = Math.ceil((w * 4) / 256) * 256;
      const buf = device.createBuffer({ size: bytesPerRow * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const out = new Uint8Array(w * h * 4);
      let busy = false;
      let ready = false;
      return {
        copy(enc) {
          if (busy) return false;
          enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow }, [w, h]);
          return true;
        },
        map() {
          busy = true;
          buf.mapAsync(GPUMapMode.READ).then(
            () => {
              const d = new Uint8Array(buf.getMappedRange());
              for (let y = 0; y < h; y++) out.set(d.subarray(y * bytesPerRow, y * bytesPerRow + w * 4), y * w * 4);
              buf.unmap();
              busy = false;
              ready = true;
            },
            () => (busy = false)
          );
        },
        result: () => (ready ? { data: out, flipY: false } : null),
        destroy: () => buf.destroy(),
      };
    };
    const det = target(DET_W, DET_H, "rgba8unorm", GPUTextureUsage.COPY_SRC);
    const washT = target(WASH_W, WASH_ROWS, "rgba8unorm", GPUTextureUsage.COPY_SRC);
    const detRB = readback(det, DET_W, DET_H);
    const washRB = readback(washT, WASH_W, WASH_ROWS);

    let mid = null, src = null, proj = null, tmp = null;
    let sw = 0, sh = 0, mw = 0, mh = 0, bw = 0, bh = 0;
    let gMid = null, gProject = null, gWash = null, gBlur = null, gFinal = null;
    let ext = null; // this update's video frame (valid until the current task ends)
    let topShown = true; // whether the top canvas (1) is showing (or fading in)
    let topFade = null; // the top canvas's opacity animation, reversed on every update
    let lastPost = 0;
    let gapAvg = 0; // average time between updates, which each fade should last
    let fresh = true; // both canvases need content (first draw or after a resize)
    let pending = null; // command encoder of the current update
    const encoder = () => pending || (pending = device.createCommandEncoder());
    const flush = () => {
      if (!pending) return;
      // Clear pending first: if finish() throws, the encoder must not stay pending and be finished
      // (and submitted) again by the next flush
      const enc = pending;
      pending = null;
      device.queue.submit([enc.finish()]);
    };

    // ── Reading the video frame ──
    // importExternalTexture samples the decoder's output directly. Given the <video> element, Safari
    // returns an all-black frame for many videos, without any error. Given a WebCodecs VideoFrame
    // made from the element it converts the frame another way, which shows those videos and keeps
    // the zero-copy path (about 0.4 ms of main thread per update for 4K, against about 12 ms for
    // copying the frame). So frames are imported through a VideoFrame where possible.
    // As a safety net each video is still checked: a small downscale through the external texture
    // is compared with three small regions copied with copyExternalImageToTexture, which converts
    // the frame the way WebGL does. Until the external texture is known to show the current video,
    // and for videos where it doesn't, the whole frame is copied instead.
    let vframe = null; // the VideoFrame the current external texture comes from
    const importFrame = (v) => {
      if (vframe) {
        vframe.close(); // the previous update's work is already submitted
        vframe = null;
      }
      if (typeof VideoFrame === "function") {
        try {
          vframe = new VideoFrame(v);
          return device.importExternalTexture({ source: vframe });
        } catch (e) {
          if (vframe) vframe.close();
          vframe = null;
        }
      }
      return device.importExternalTexture({ source: v });
    };
    const CHK_W = 32, CHK_H = 18, PROBE_W = 64, PROBE_H = 36;
    const chk = target(CHK_W, CHK_H, "rgba8unorm", GPUTextureUsage.COPY_SRC);
    const probe = device.createTexture({
      size: [PROBE_W, PROBE_H * 3],
      format: "rgba8unorm",
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    let frame = null; // full-size copy of the video frame (copy mode)
    let videoKey = ""; // source and size of the video the checks below refer to
    let keySrc = "", keyW = 0, keyH = 0;
    let extOK = false; // the external texture shows the current video
    // A check found the frame too dark to tell. Meanwhile the external texture is used instead of a
    // full-size copy: many videos start from black, and copying them meant a texture the size of
    // the video (about 33 MB at 4K) plus a full-frame copy on every update. A dark glow looks the
    // same either way, and the checks keep running twice a second, so a video that can't be read
    // directly goes back to copying as soon as a frame is bright enough to tell.
    let extDark = false;
    let extBroken = false; // it doesn't (until the video changes)
    let checking = false;
    let lastCheck = 0;
    let copyMode = false; // this update reads `frame` instead of `ext`
    let brokenVotes = 0; // consecutive checks where the external texture was black but the copy was not
    let failingSince = 0; // when frames started failing to load (0 while they load)

    // Brightest channel value in a texture, read back asynchronously. The buffer is added to
    // `bufs` as soon as it is made, so the caller can destroy it if the readback never starts.
    const readMax = (tex, w, h, enc, bufs) => {
      const bytesPerRow = Math.ceil((w * 4) / 256) * 256;
      const buf = device.createBuffer({ size: bytesPerRow * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      bufs.push(buf);
      enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow }, [w, h]);
      return () =>
        buf.mapAsync(GPUMapMode.READ).then(() => {
          const d = new Uint8Array(buf.getMappedRange());
          let mx = 0;
          for (let y = 0; y < h; y++) {
            for (let i = y * bytesPerRow, end = i + w * 4; i < end; i += 4) mx = Math.max(mx, d[i], d[i + 1], d[i + 2]);
          }
          buf.unmap();
          buf.destroy();
          return mx;
        }, (e) => {
          buf.destroy(); // mapping failed (device lost or destroyed): don't leave the buffer behind
          throw e;
        });
    };

    const checkExternal = (v) => {
      checking = true;
      lastCheck = performance.now();
      const key = videoKey;
      const bufs = []; // this check's readback buffers; mapAsync destroys them once it starts
      try {
        const vw = v.videoWidth, vh = v.videoHeight;
        const w = Math.min(PROBE_W, vw), h = Math.min(PROBE_H, vh);
        const enc = encoder();
        put(U.chk, [0, 0, 1, 1, 1 / CHK_W / 4, 1 / CHK_H / 4, 0, 0]);
        pass(enc, viewOf(chk), P.ext8, group(P.ext8, ext, U.chk));
        // Three regions along the diagonal, which stay clear of letterboxing bars
        for (let k = 0; k < 3; k++) {
          const origin = [Math.floor(((vw - w) * (k + 1)) / 4), Math.floor(((vh - h) * (k + 1)) / 4)];
          device.queue.copyExternalImageToTexture({ source: v, origin }, { texture: probe, origin: [0, k * PROBE_H] }, [w, h]);
        }
        const extMax = readMax(chk, CHK_W, CHK_H, enc, bufs);
        const copyMax = readMax(probe, PROBE_W, PROBE_H * 3, enc, bufs);
        flush();
        const reads = [extMax(), copyMax()];
        bufs.length = 0; // the mapAsync calls above take over (and destroy) the buffers
        Promise.all(reads).then(
          ([e, c]) => {
            checking = false;
            if (destroyed || key !== videoKey) return;
            if (e > 4) {
              extOK = true;
              extDark = false;
              brokenVotes = 0;
            } else if (c > 24) {
              extDark = false;
              // Copy until it is settled; a second check on another frame decides (a dark frame with a
              // few bright pixels can fool one check)
              extOK = false;
              if (++brokenVotes >= 2) {
                extBroken = true;
                console.info("[Ambient Light] WebGPU can't read this video directly; copying its frames instead.");
              }
            }
            // Both dark: probably a dark scene, so check again on a later update. Unless a check
            // already pointed to a broken video, read it directly until then.
            else if (!extOK && !brokenVotes) extDark = true;
          },
          () => (checking = false)
        );
      } catch (e) {
        // The check threw before mapAsync could take the buffers: destroy them now, and drop the
        // unfinished encoder so the next flush does not submit copies to destroyed buffers
        for (const b of bufs) b.destroy();
        pending = null;
        // Try again on a later update; meanwhile the copied frame keeps the glow right
        checking = false;
      }
    };

    // A pass from the current video frame (external texture or copied frame) into `view`
    let frameGroups = new Map(); // bind groups of the copied frame (made once per frame texture)
    const fromVideo = (view, toSrc, buf, blend) => {
      const pipeline = copyMode ? (toSrc ? P.midSrc : P.tex8) : toSrc ? P.extSrc : P.ext8;
      let g;
      if (copyMode) {
        const k = pipeline === P.tex8 ? buf : pipeline; // P.tex8 is used with several buffers
        g = frameGroups.get(k);
        if (!g) frameGroups.set(k, (g = group(pipeline, viewOf(frame), buf)));
      } else g = group(pipeline, ext, buf);
      pass(encoder(), view, pipeline, g, blend);
    };

    return {
      kind: "WebGPU",
      canvas: wrap,
      cssFilter: false,

      setGeometry(g) {
        if (lost) return false;
        let resized = false;
        if (g.sw !== sw || g.sh !== sh || !src) {
          sw = g.sw;
          sh = g.sh;
          if (src) src.destroy();
          src = target(sw, sh, "rgba16float");
          gProject = group(P.project, viewOf(src), U.project);
          gWash = group(P.tex8, viewOf(src), U.wash);
          resized = true;
        }
        if (g.mw !== mw || g.mh !== mh) {
          mw = g.mw;
          mh = g.mh;
          if (mid) mid.destroy();
          mid = mw ? target(mw, mh) : null;
          gMid = mid ? group(P.midSrc, viewOf(mid), U.src) : null;
        }
        if (g.bw !== bw || g.bh !== bh || !proj) {
          bw = g.bw;
          bh = g.bh;
          for (const c of cv) {
            c.width = bw;
            c.height = bh;
          }
          if (proj) proj.destroy();
          if (tmp) tmp.destroy();
          proj = target(bw, bh);
          tmp = target(bw, bh);
          gBlur = group(P.blur, viewOf(proj), U.blur);
          gFinal = group(P.final, viewOf(tmp), U.final);
          fresh = true;
          resized = true;
        }
        return resized;
      },

      upload(v) {
        ext = null;
        copyMode = false;
        if (lost || !src) return false;
        const vw = v.videoWidth, vh = v.videoHeight;
        const srcUrl = v.currentSrc;
        if (srcUrl !== keySrc || vw !== keyW || vh !== keyH) {
          keySrc = srcUrl;
          keyW = vw;
          keyH = vh;
          const key = srcUrl + "|" + vw + "x" + vh;
          // A new video, or a new resolution (which can come from another decoder): check again
          videoKey = key;
          extOK = extBroken = extDark = false;
          brokenVotes = 0;
          lastCheck = 0;
          failingSince = 0;
        }
        try {
          if (extBroken && vframe) {
            vframe.close(); // copying only: don't hold on to a decoder frame
            vframe = null;
          }
          if (!extBroken) {
            ext = importFrame(v);
            // Until it works check twice a second; once it works, every 10 s (the decoder can change
            // without the size changing)
            const since = performance.now() - lastCheck;
            if (!checking && (extOK ? since > 10000 : since > 500)) checkExternal(v);
          }
          if (!extOK && !extDark) {
            if (!frame || frame.width !== vw || frame.height !== vh) {
              if (frame) frame.destroy();
              frameGroups = new Map();
              frame = device.createTexture({
                size: [vw, vh],
                format: "rgba8unorm",
                usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
              });
            }
            device.queue.copyExternalImageToTexture({ source: v }, { texture: frame }, [vw, vh]);
            copyMode = true;
          } else if (frame) {
            frame.destroy();
            frame = null;
            frameGroups = new Map();
          }
        } catch (e) {
          // If frames keep failing to load for 2 s (not just a hiccup), let WebGL take over
          const now = performance.now();
          if (!failingSince) failingSince = now;
          else if (now - failingSince > 2000 && !v.seeking) {
            gpuDisabled = true;
            fail(e && e.message);
          }
          return false;
        }
        failingSince = 0;
        return true;
      },

      // All of an update's work goes into one command encoder, submitted once (fewer messages to
      // Safari's GPU process); readbacks submit early because they map their buffer afterwards
      detect() {
        if (lost || (!ext && !copyMode)) return null;
        put(U.det, [0, 0, 1, 1, 1 / DET_W / 4, 1 / DET_H / 4, 0, 0]);
        fromVideo(viewOf(det), false, U.det);
        const copied = detRB.copy(encoder());
        flush();
        if (copied) detRB.map();
        return detRB.result();
      },

      sampleWash() {
        if (lost || !src) return null;
        put(U.wash, [0, 0, 1, 1, 1 / WASH_W / 4, 1 / WASH_ROWS / 4, 0, 0]);
        pass(encoder(), viewOf(washT), P.tex8, gWash);
        const copied = washRB.copy(encoder());
        flush();
        if (copied) washRB.map();
        return washRB.result();
      },

      accumulate(a) {
        if (lost || !src || (!ext && !copyMode)) return;
        const c = [crop.l, crop.t, 1 - crop.l - crop.r, 1 - crop.t - crop.b];
        if (mid) {
          put(U.mid, [...c, c[2] / mw / 4, c[3] / mh / 4, 0, 0]);
          fromVideo(viewOf(mid), false, U.mid);
          put(U.src, [0, 0, 1, 1, 1 / sw / 4, 1 / sh / 4, 0, 0]);
          pass(encoder(), viewOf(src), P.midSrc, gMid, a);
        } else {
          put(U.src, [...c, c[2] / sw / 4, c[3] / sh / 4, 0, 0]);
          fromVideo(viewOf(src), true, U.src, a);
        }
      },

      post() {
        if (lost || !src || !proj || !geo) return;
        // Space the 25 taps so they cover ±3σ
        const s = Math.max(0.5, geo.sigma);
        const step = Math.max(1, s / 4);
        const sigma = s / step;
        const bg = root.hasAttribute("dark") ? 0 : 1; // the page background (see the styles)
        put(U.project, [...geo.area, ...geo.scale, ...geo.step, ...geo.marg, ...geo.fade, geo.maxRing, 0, 0, 0]);
        put(U.blur, [step / bw, 0, sigma, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        put(U.final, [0, step / bh, sigma, 0, S.brightness / 100, S.contrast / 100, S.saturation / 100, 0, bg, bg, bg, 0]);

        // The z-order of the two canvases never changes: the top one (1) fades in or out. A new
        // frame goes into the canvas that is hidden right now (the bottom one while the top one is
        // showing, else the top one), then the top one fades out or in to reveal it. Changing the
        // z-order instead would make Safari update the whole page's layers on every update.
        // Each fade lasts about as long as the gap to the next update, measured rather than taken from
        // the frame limit: the video's frame rate, throttling and timers decide the real gap, and a
        // fade that ends early leaves a visible step until the next frame
        const now = performance.now();
        const gap = now - lastPost;
        lastPost = now;
        if (gap > 0 && gap < 250) gapAvg = gapAvg ? gapAvg * 0.8 + gap * 0.2 : gap;
        // Above about 40 updates a second a new frame comes every few ms and fading adds nothing you
        // can see, while it costs CPU (about 7% of a core at 60 updates a second), so it is skipped.
        // A paused video gets no later update that would reveal a hidden canvas, so it doesn't fade
        // either: with crossfade on, both canvases get the frame; otherwise only the visible one.
        const fast = gapAvg > 0 && gapAvg < 25;
        const paused = !video || video.paused;
        const fade = S.crossfade && !fresh && !paused && !fast;
        const visible = topShown ? 1 : 0;
        const targets = fresh || (S.crossfade && paused) ? [0, 1] : fade ? [1 - visible] : [visible];
        const enc = encoder();
        pass(enc, viewOf(proj), P.project, gProject);
        pass(enc, viewOf(tmp), P.blur, gBlur);
        for (const n of targets) pass(enc, ctx[n].getCurrentTexture().createView(), P.final, gFinal);
        flush();
        fresh = false;

        if (fade) {
          const dur = clamp(Math.round((gapAvg || 1000 / S.fps) / 4) * 4, 12, 240);
          if (!topFade) {
            topFade = cv[1].animate([{ opacity: 0 }, { opacity: 1 }], { duration: dur, easing: "linear", fill: "both" });
            topFade.finish(); // start with the top canvas showing
          } else if (Math.abs(topFade.effect.getTiming().duration - dur) > dur * 0.15) {
            topFade.effect.updateTiming({ duration: dur });
          }
          topFade.reverse(); // fades out when showing, in when hidden (from wherever it is)
          topShown = !topShown;
        }
      },

      // End of an update: submit what is still queued and let go of the video frame. Once the work
      // is submitted the VideoFrame is no longer needed, and holding on to it would keep a decoder
      // frame (about 12 MB at 4K) alive for as long as the loop sleeps: while paused, scrolled away
      // or in a background tab.
      endUpdate() {
        flush();
        ext = null;
        if (vframe) {
          vframe.close();
          vframe = null;
        }
      },

      // Nothing will be drawn for a while (paused, tab hidden, scrolled away): drop the full-size
      // copy of the video frame (about 33 MB at 4K), which the next update makes again
      trim() {
        if (!frame || drawing) return;
        frame.destroy();
        frame = null;
        frameGroups = new Map();
      },

      // Whether the current video is read by copying its frames (shown in the settings panel)
      copying: () => extBroken,

      // The renderer is dropped on every page that isn't a watch page and on every switch to and from
      // fullscreen, so each video opened from the home page or search makes a new one. Everything is
      // released right away instead of waiting for garbage collection, which these objects hardly
      // trigger: the canvases' WebGPU drawing buffers live outside the JavaScript heap, and the fade
      // animation (fill: both) kept the old canvases attached to the document's timeline.
      destroy() {
        destroyed = true;
        if (topFade) topFade.cancel();
        topFade = null;
        if (vframe) vframe.close();
        vframe = null;
        ext = null;
        pending = null;
        for (const x of ctx) {
          try {
            x.unconfigure();
          } catch (e) {}
        }
        for (const c of cv) c.width = c.height = 0;
        for (const t of [src, mid, proj, tmp, frame, det, washT, chk, probe]) if (t) t.destroy();
        for (const b of Object.values(U)) b.destroy();
        detRB.destroy();
        washRB.destroy();
        src = mid = proj = tmp = frame = null;
        gMid = gProject = gWash = gBlur = gFinal = null;
        frameGroups = new Map();
        uniforms.clear();
        layouts.clear();
        wrap.remove();
        device.destroy();
      },
    };
  }

  // WebGPU → WebGL → Canvas2D. WebGPU needs an async setup, so renderers are created asynchronously.
  async function createRenderer(gen) {
    if (S.webgl && S.webgpu && !gpuDisabled && gpuLosses < 2 && navigator.gpu) {
      const setup = createGPURenderer();
      let timer = 0;
      try {
        // A setup that never finishes would leave the page without a glow
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("WebGPU setup timed out")), 3000);
        });
        const r = await Promise.race([setup, timeout]);
        clearTimeout(timer);
        if (r) return r;
      } catch (e) {
        clearTimeout(timer);
        // A stale setup (already replaced by a newer one) must not turn WebGPU off for the new one
        if (gen === rendererGen) gpuDisabled = true;
        setup.then((late) => late && late.destroy(), () => {}); // finished after the timeout: not used
        console.warn("[Ambient Light] WebGPU is unavailable, falling back to WebGL.", e);
      }
    }
    if (S.webgl) {
      try {
        const r = createGLRenderer();
        if (r) return r;
      } catch (e) {
        console.warn("[Ambient Light] WebGL is unavailable, falling back to Canvas2D.", e);
      }
    }
    return create2DRenderer();
  }

  let rendererGen = 0; // bumped whenever the current or pending renderer is dropped
  let pendingGen = 0;

  function startRenderer() {
    if (renderer || pendingGen || !box) return;
    const gen = (pendingGen = ++rendererGen);
    createRenderer(gen).then((r) => {
      if (pendingGen === gen) pendingGen = 0;
      if (gen !== rendererGen || !box) {
        r.destroy();
        return;
      }
      renderer = r;
      try {
        placeGlow();
        updateStatus();
        needFull = true;
        geo = null;
        lastRect = "";
        layout();
        drawNow();
      } catch (e) {
        rendererFailed(e);
      } finally {
        restartLoop();
      }
    }, (e) => {
      if (pendingGen === gen) pendingGen = 0;
      console.warn("[Ambient Light] Could not create a renderer.", e);
    });
  }

  // The glow goes below the comments glow, which stays on top (the WebGPU glow is opaque)
  function placeGlow() {
    if (!renderer || !box) return;
    const above = wash && wash.canvas.parentElement === box ? wash.canvas : null;
    if (renderer.canvas.parentElement !== box || renderer.canvas.nextSibling !== above) box.insertBefore(renderer.canvas, above);
  }

  function dropRenderer() {
    rendererGen++;
    pendingGen = 0;
    if (renderer) renderer.destroy();
    renderer = null;
    geo = null;
    lastRect = "";
  }

  function rebuildRenderer() {
    dropRenderer();
    updateStatus();
    startRenderer();
  }

  // ───────────────────────── Attach / detach ─────────────────────────
  function isWatchPage() {
    const p = location.pathname;
    return p === "/watch" || p.startsWith("/live/");
  }

  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  }

  function findTargets() {
    const flexy = document.querySelector("ytd-watch-flexy:not([hidden])");
    const c = document.querySelector("#content.ytd-app");
    if (!flexy || !c) return null;
    const p = flexy.querySelector("#movie_player");
    const v = p && p.querySelector("video.html5-main-video");
    if (!v) return null;
    return { content: c, player: p, video: v };
  }

  function ensure() {
    const t = S.enabled && isWatchPage() && !isFullscreen() ? findTargets() : null;
    ensureButton(t ? t.player : document.querySelector("ytd-watch-flexy:not([hidden]) #movie_player"));

    if (!t) {
      deactivate();
      return;
    }

    player = t.player;
    if (t.video !== video) bindVideo(t.video);
    if (!box || box.parentElement !== t.content) attach(t.content);

    root.classList.add("ambl-on");
    root.classList.toggle("ambl-header-clear", !!S.headerTransparent);
    root.classList.toggle("ambl-search-clear", !!S.searchClear);
    applyReadability();
    if (S.headerTransparent) markHeader();
    if (S.searchClear) markSearchbox();
    markPanels();
    applyTheme();
    updateAtTop();

    // Also re-check the position, in case the player moved without resizing (banners etc.)
    layout();

    // Recover a missing renderer, and keep trying the first frame (a paused video sends no frames)
    if (box && box.isConnected && !renderer && !pendingGen) startRenderer();
    if (renderer && box && !box.classList.contains("ambl-ready") && video.readyState >= 2) {
      needFull = true;
      drawNow();
    }

    // Watchdog for requestVideoFrameCallback occasionally stalling (e.g. Safari tab switches)
    if (!video.paused && !document.hidden && inView && performance.now() - lastDraw > 1500) restartLoop();
  }

  function attach(c) {
    content = c;
    if (!box) {
      box = document.createElement("div");
      box.id = "ambl-root";
    }
    c.insertBefore(box, c.firstChild);

    if (resizeObs) resizeObs.disconnect();
    if (window.ResizeObserver) {
      resizeObs = new ResizeObserver(() => layout());
      resizeObs.observe(video);
    }
    if (wash) wash.target = null; // observed again by the new ResizeObserver in layoutWash()

    // Stop rendering entirely while the video is far off-screen (e.g. reading comments)
    if (viewObs) viewObs.disconnect();
    inView = true;
    if (window.IntersectionObserver) {
      viewObs = new IntersectionObserver(
        (entries) => {
          const visible = entries[entries.length - 1].isIntersecting;
          if (visible === inView) return;
          inView = visible;
          if (!inView) return;
          // The glow is not redrawn while off-screen, so catch up right away (a paused video
          // delivers no new frames)
          if (video && video.paused) drawNow();
          restartLoop();
        },
        { rootMargin: "300px" }
      );
      viewObs.observe(video);
    }

    if (!renderer) startRenderer();
    else placeGlow();

    needFull = true;
    geo = null;
    lastRect = "";
    layout();
    drawNow();
    restartLoop();
  }

  function bindVideo(v) {
    unbindVideo();
    video = v;
    for (const [ev, fn] of Object.entries(VIDEO_EVENTS)) video.addEventListener(ev, fn);
    // YouTube resizes the video through its style attribute
    styleObs = new MutationObserver(() => layout());
    styleObs.observe(video, { attributes: true, attributeFilter: ["style"] });
    if (resizeObs) resizeObs.observe(video);
    if (viewObs) viewObs.observe(video);
    needFull = true;
    resetCrop();
  }

  function unbindVideo() {
    if (!video) return;
    stopLoop();
    for (const [ev, fn] of Object.entries(VIDEO_EVENTS)) video.removeEventListener(ev, fn);
    if (styleObs) styleObs.disconnect();
    styleObs = null;
    if (resizeObs) resizeObs.unobserve(video);
    if (viewObs) viewObs.unobserve(video);
    video = null;
  }

  function deactivate() {
    if (!video && !renderer && !wash && !root.classList.contains("ambl-on")) return;
    unbindVideo();
    removeWash();
    if (resizeObs) resizeObs.disconnect();
    resizeObs = null;
    if (viewObs) viewObs.disconnect();
    viewObs = null;
    // Release GPU memory (video texture etc.)
    dropRenderer();
    if (box) {
      box.classList.remove("ambl-ready");
      box.remove();
    }
    content = null;
    player = null;
    root.classList.remove("ambl-on", "ambl-header-clear", "ambl-search-clear", "ambl-top");
    clearReadability();
    clearPanels();
    restoreTheme();
    updateStatus();
  }

  // ───────────────────────── Theme / header ─────────────────────────
  function applyTheme() {
    if (!S.forceDark) {
      restoreTheme();
      return;
    }
    if (!root.hasAttribute("dark")) {
      root.setAttribute("dark", "");
      forcedDark = true;
    }
    if (forcedDark) {
      const m = document.querySelector("ytd-masthead");
      if (m && !m.hasAttribute("dark")) m.setAttribute("dark", "");
    }
  }

  function restoreTheme() {
    if (!forcedDark) return;
    forcedDark = false;
    root.removeAttribute("dark");
    const m = document.querySelector("ytd-masthead");
    if (m) m.removeAttribute("dark");
  }

  // Readability boost: 0 = off; higher values strengthen halos, boxes and the header dim
  const READ_VARS = ["--ambl-text-shadow", "--ambl-icon-filter", "--ambl-box", "--ambl-head-dim", "--ambl-search-bg"];
  let readKey = "";
  function applyReadability() {
    const r = clamp((S.readability || 0) / 100, 0, 1);
    const dark = root.hasAttribute("dark");
    root.classList.toggle("ambl-read", r > 0);
    const key = r + (dark ? "d" : "l");
    if (key === readKey && root.style.getPropertyValue("--ambl-box")) return;
    readKey = key;
    const c = dark ? "0,0,0" : "255,255,255";
    const a = (v) => (v * r).toFixed(2);
    const set = (k, v) => root.style.setProperty(k, v);
    set("--ambl-text-shadow", `0 0 2px rgba(${c},${a(0.9)}), 0 0 6px rgba(${c},${a(0.7)})`);
    set("--ambl-icon-filter", `drop-shadow(0 0 1px rgba(${c},${a(0.85)})) drop-shadow(0 0 4px rgba(${c},${a(0.55)}))`);
    set("--ambl-box", dark ? `rgba(0,0,0,${(0.12 + 0.38 * r).toFixed(2)})` : `rgba(255,255,255,${(0.2 + 0.45 * r).toFixed(2)})`);
    set("--ambl-head-dim", dark ? `rgba(0,0,0,${a(0.45)})` : `rgba(255,255,255,${a(0.5)})`);
    set("--ambl-search-bg", dark ? `rgba(0,0,0,${a(0.4)})` : `rgba(255,255,255,${a(0.45)})`);
  }

  function clearReadability() {
    READ_VARS.forEach((k) => root.style.removeProperty(k));
    readKey = "";
    root.classList.remove("ambl-read");
  }

  function updateAtTop() {
    if (!root.classList.contains("ambl-on")) return;
    const top = window.scrollY < 1;
    if (root.classList.contains("ambl-top") !== top) root.classList.toggle("ambl-top", top);
  }

  // Mark elements with a background color inside the search bar (independent of class names).
  // Marked elements become transparent via CSS; re-rendered ones are picked up within a second.
  function hasFill(color) {
    const m = /rgba?\(([^)]*)\)/.exec(color || "");
    if (!m) return !!color && color !== "transparent";
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    return parts.length < 4 || parseFloat(parts[3]) > 0;
  }

  // Mark header-wide background layers. Small elements such as buttons and badges are left alone.
  function markHeader() {
    const mh = document.querySelector("#masthead-container");
    if (!mh) return;
    const minW = window.innerWidth * 0.6;
    for (const el of [mh, ...mh.querySelectorAll("*")]) {
      if (el.hasAttribute("data-ambl-hdr")) continue;
      const r = el.getBoundingClientRect();
      if (r.width < minW || r.height < 24) continue;
      const cs = getComputedStyle(el);
      const bf = cs.backdropFilter || cs.webkitBackdropFilter || "none";
      if (hasFill(cs.backgroundColor) || cs.backgroundImage !== "none" || bf !== "none") el.setAttribute("data-ambl-hdr", "");
    }
  }

  function markSearchbox() {
    const mh = document.querySelector("#masthead-container");
    if (!mh) return;
    for (const group of mh.querySelectorAll("yt-searchbox, ytd-searchbox, #voice-search-button")) {
      // While hovered or focused the original colors are showing, so skip this round
      if (group.matches(":hover, :focus-within")) continue;
      for (const el of [group, ...group.querySelectorAll("*")]) {
        if (el.hasAttribute("data-ambl-clear")) continue;
        // Do not skip suggestion containers: some designs wrap the input inside them.
        // (While typing, :focus-within restores the original background immediately.)
        if (hasFill(getComputedStyle(el).backgroundColor)) el.setAttribute("data-ambl-clear", "");
      }
    }
  }

  // ───────────────────────── Comments glow ─────────────────────────
  // The comments get a soft wash of the video's colors (weighted toward its bottom edge, where the
  // light "falls" from). Like the main glow it lives in #ambl-root in document coordinates, so it
  // scrolls with the page without any JavaScript. The canvas is WASH_W x (rows) pixels, stretched
  // with a CSS transform; bilinear scaling turns it into smooth gradients.
  const smooth = (t) => {
    t = clamp(t, 0, 1);
    return t * t * (3 - 2 * t);
  };
  const washTmp = new Float32Array(WASH_W * 3);

  function findComments() {
    const el = document.querySelector("ytd-watch-flexy:not([hidden]) ytd-comments#comments");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width >= 50 && r.height >= 20 ? { el, r } : null;
  }

  function washVisible() {
    return !!wash && washInView;
  }

  function unobserveWashTarget() {
    if (!wash || !wash.target || !resizeObs) return;
    resizeObs.unobserve(wash.target);
    if (wash.target.parentElement) resizeObs.unobserve(wash.target.parentElement);
  }

  function removeWash() {
    if (!wash) return;
    unobserveWashTarget();
    if (washObs) washObs.disconnect();
    washObs = null;
    wash.canvas.remove();
    wash.canvas.width = wash.canvas.height = 0; // free now, not on GC
    wash = null;
    washInView = false;
  }

  function layoutWash() {
    const c = S.commentsGlow > 0 && box ? findComments() : null;
    if (!c) {
      removeWash();
      return;
    }
    if (!wash) {
      const canvas = document.createElement("canvas");
      canvas.width = WASH_W;
      canvas.height = 1;
      wash = { canvas, ctx: canvas.getContext("2d"), img: null, rows: 0, ax: null, ay: null, target: null, key: "", has: false };
      washSnap = true;
      if (window.IntersectionObserver) {
        // Keep sampling the video while the comments are on screen, even with the video scrolled away
        washObs = new IntersectionObserver((entries) => {
          const visible = entries[entries.length - 1].isIntersecting;
          if (visible === washInView) return;
          washInView = visible;
          if (!visible) return;
          washSnap = true;
          drawNow();
          if (!running) restartLoop();
        });
        washObs.observe(canvas);
      } else {
        washInView = true;
      }
    }
    // Above the main glow: the WebGPU glow is opaque and would hide it
    if (wash.canvas.parentElement !== box || box.lastChild !== wash.canvas) box.appendChild(wash.canvas);

    // Follow the comments' size (more loaded) and position (description expanded etc.)
    if (wash.target !== c.el) {
      unobserveWashTarget();
      wash.target = c.el;
      if (resizeObs) {
        resizeObs.observe(c.el);
        if (c.el.parentElement) resizeObs.observe(c.el.parentElement);
      }
    }

    const r = c.r;
    const side = r.width * 0.08;
    const lead = Math.min(320, window.innerHeight * 0.4); // fade-in above the comments
    const tail = 160; // fade-out below them
    const x = r.left + window.scrollX - side;
    const y = r.top + window.scrollY - lead;
    const w = r.width + 2 * side;
    const h = r.height + lead + tail;
    const rows = Math.round(clamp(h / 80, 8, 256));
    const key = [x, y, w, h, S.commentsGlow].map((n) => n.toFixed(1)).join(",");
    if (key === wash.key) return;
    wash.key = key;

    if (rows !== wash.rows) {
      wash.rows = rows;
      wash.canvas.height = rows;
      wash.img = wash.ctx.createImageData(WASH_W, rows);
    }
    wash.ax = new Float32Array(WASH_W);
    for (let i = 0; i < WASH_W; i++) {
      const u = (i + 0.5) / WASH_W;
      wash.ax[i] = smooth(u / 0.18) * smooth((1 - u) / 0.18);
    }
    wash.ay = new Float32Array(rows);
    for (let j = 0; j < rows; j++) {
      const yy = ((j + 0.5) / rows) * h;
      wash.ay[j] = smooth(yy / (2 * lead)) * smooth((h - yy) / tail);
    }

    const cs = wash.canvas.style;
    cs.width = WASH_W + "px";
    cs.height = rows + "px";
    cs.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) scale(${(w / WASH_W).toFixed(4)}, ${(h / rows).toFixed(4)})`;
    paintWash();
  }

  function paintWash() {
    if (!wash || !wash.img) return;
    const strength = wash.has ? (S.commentsGlow / 100) * 0.8 : 0;
    const d = wash.img.data;
    for (let j = 0; j < wash.rows; j++) {
      for (let i = 0; i < WASH_W; i++) {
        const p = (j * WASH_W + i) * 4;
        d[p] = washCol[i * 3] * 255;
        d[p + 1] = washCol[i * 3 + 1] * 255;
        d[p + 2] = washCol[i * 3 + 2] * 255;
        d[p + 3] = 255 * strength * wash.ax[i] * wash.ay[j];
      }
    }
    wash.ctx.putImageData(wash.img, 0, 0);
  }

  function updateWash() {
    const s = renderer.sampleWash();
    if (!s) return;
    const d = s.data;
    const bri = S.brightness / 100;
    const con = S.contrast / 100;
    const sat = S.saturation / 100;
    for (let i = 0; i < WASH_W; i++) {
      let r = 0, g = 0, b = 0, ws = 0;
      for (let y = 0; y < WASH_ROWS; y++) {
        const row = s.flipY ? WASH_ROWS - 1 - y : y; // y = 0 is the top of the video
        const p = (row * WASH_W + i) * 4;
        const wt = y + 1;
        r += d[p] * wt;
        g += d[p + 1] * wt;
        b += d[p + 2] * wt;
        ws += wt;
      }
      // Same color adjustments as the glow shader
      const adj = (v) => ((v / ws / 255 - 0.5) * con + 0.5) * bri;
      r = adj(r);
      g = adj(g);
      b = adj(b);
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      washTmp[i * 3] = clamp(l + (r - l) * sat, 0, 1);
      washTmp[i * 3 + 1] = clamp(l + (g - l) * sat, 0, 1);
      washTmp[i * 3 + 2] = clamp(l + (b - l) * sat, 0, 1);
    }
    // Soften the steps between neighboring columns, then ease toward the new colors
    const k = washSnap || needFull || !wash.has ? 1 : 0.35; // jump on seeks and new videos
    for (let i = 0; i < WASH_W; i++) {
      const a = Math.max(i - 1, 0) * 3;
      const c = Math.min(i + 1, WASH_W - 1) * 3;
      for (let ch = 0; ch < 3; ch++) {
        const v = (washTmp[a + ch] + 2 * washTmp[i * 3 + ch] + washTmp[c + ch]) / 4;
        washCol[i * 3 + ch] += (v - washCol[i * 3 + ch]) * k;
      }
    }
    washSnap = false;
    wash.has = true;
    paintWash();
  }

  // Panels beside the player (comments, description, transcript, chat, "Ask"...): their markup
  // differs between YouTube layouts, so instead of class names the script probes what is shown
  // next to the player (plus visible side-panel comments and expanded engagement panels), finds
  // the outermost opaque layer around it and marks it (translucent box) plus the wide opaque
  // layers inside it (transparent). Each element is checked once; content loaded later is picked
  // up on the next round.
  const THREAD_SEL = "ytd-comment-thread-renderer, ytd-comment-view-model, yt-comment-view-model";
  const PANEL_SEL = 'ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"]';
  let panelRoots = [];
  let panelSeen = new WeakSet();

  function clearPanels() {
    for (const el of document.querySelectorAll("[data-ambl-panel], [data-ambl-panel-root]")) {
      el.removeAttribute("data-ambl-panel");
      el.removeAttribute("data-ambl-panel-root");
    }
    panelRoots = [];
    panelSeen = new WeakSet();
  }

  function panelAnchors(flexy) {
    const out = [];
    // Whatever is shown right beside the player
    const p = player && player.getBoundingClientRect();
    if (p && p.width) {
      const x = p.right + 40;
      const y = p.top + p.height * 0.4;
      if (x < window.innerWidth - 20 && y > 0 && y < window.innerHeight) {
        const el = document.elementFromPoint(x, y);
        if (el && flexy.contains(el) && !player.contains(el)) out.push(el);
      }
    }
    for (const t of flexy.querySelectorAll(THREAD_SEL)) {
      if (t.closest("#below")) continue; // under the video: handled by the wash
      if (t.getClientRects().length) {
        out.push(t);
        break;
      }
    }
    for (const ep of flexy.querySelectorAll(PANEL_SEL)) out.push(ep);
    return out;
  }

  // Outermost opaque layer around an element, short of page-wide containers (the page
  // background is handled separately) and the parts under the video (styled by the CSS above)
  function panelRootOf(anchor, flexy) {
    const maxW = window.innerWidth * 0.6;
    let root = null;
    for (let el = anchor; el && el !== flexy; el = el.parentElement) {
      if (el.id === "below" || el.tagName === "YTD-PLAYLIST-PANEL-RENDERER" || (player && el.contains(player))) return null;
      const r = el.getBoundingClientRect();
      if (r.width >= maxW) break;
      // Panel-sized only, so a hovered video card is never taken for a panel
      if (r.width >= 200 && r.height >= 240 && (el.hasAttribute("data-ambl-panel-root") || hasFill(getComputedStyle(el).backgroundColor))) root = el;
    }
    return root;
  }

  function markPanels() {
    const flexy = document.querySelector("ytd-watch-flexy:not([hidden])");
    if (!flexy) {
      if (panelRoots.length) clearPanels();
      return;
    }
    const roots = [];
    const add = (r) => r && !roots.some((x) => x.contains(r)) && roots.push(r);
    for (const a of panelAnchors(flexy)) add(panelRootOf(a, flexy));
    // Keep earlier panels that are still shown (e.g. while the player is scrolled away)
    for (const r of panelRoots) if (r.isConnected && r.getClientRects().length && flexy.contains(r)) add(r);
    // A panel may contain one found earlier
    const final = roots.filter((r) => !roots.some((x) => x !== r && x.contains(r)));

    if (final.length !== panelRoots.length || final.some((r) => !panelRoots.includes(r))) {
      clearPanels();
      panelRoots = final;
      for (const r of final) r.setAttribute("data-ambl-panel-root", "");
    }
    for (const root of panelRoots) {
      const minW = root.getBoundingClientRect().width * 0.6;
      for (const el of root.querySelectorAll("*")) {
        if (panelSeen.has(el)) continue;
        panelSeen.add(el);
        if (el.getBoundingClientRect().width < minW) continue;
        if (hasFill(getComputedStyle(el).backgroundColor)) el.setAttribute("data-ambl-panel", "");
      }
    }
  }

  // ───────────────────────── Layout ─────────────────────────
  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  function layout() {
    if (!box || !video || !content || !renderer) return;
    const cr = content.getBoundingClientRect();
    const vr = video.getBoundingClientRect();
    if (vr.width < 20 || vr.height < 20 || !video.videoWidth) return;

    // Anchor the glow layer at the document origin even when #content starts below the header
    // (otherwise the glow is clipped and the header area stays black)
    const offX = Math.round(cr.left + window.scrollX);
    const offY = Math.round(cr.top + window.scrollY);
    const bs = box.style;
    if (bs.left !== -offX + "px" || bs.top !== -offY + "px") {
      bs.left = -offX + "px";
      bs.top = -offY + "px";
      bs.width = "calc(100% + " + offX + "px)";
      bs.height = "calc(100% + " + offY + "px)";
    }
    layoutWash();

    // Visible picture area without detected black bars (document coordinates, scroll-independent)
    const x = vr.left + window.scrollX + vr.width * crop.l;
    const y = vr.top + window.scrollY + vr.height * crop.t;
    const w = vr.width * (1 - crop.l - crop.r);
    const h = vr.height * (1 - crop.t - crop.b);

    const key = [x, y, w, h, renderer.kind, S.blur, S.edge, S.spread, S.fadeStart, S.fadeCurve, S.brightness, S.contrast, S.saturation]
      .map((n) => (typeof n === "number" ? n.toFixed(1) : n))
      .join(",");
    if (key === lastRect && geo) return;
    lastRect = key;

    // Same math as the original: each ring grows by edge% of the long side; rings = spread / edge
    const L = Math.max(w, h);
    const stepPx = (S.edge / 100) * L;
    const rings = S.spread > 0 ? Math.round(S.spread / S.edge) : 0;
    const margin = (rings * stepPx) / 2;
    const sigma = Math.max(0.5, (S.blur * vr.height * 1.275) / 512); // blur radius of the original
    const pad = renderer.cssFilter ? margin : margin + Math.ceil(3 * sigma);
    const ow = w + 2 * pad;
    const oh = h + 2 * pad;

    // Output resolution: just enough for the blur to span ~2.5 texels (more is wasted work)
    const texel = Math.max(sigma / 2.5, ow / 384, oh / 384, 1);
    const bw = Math.round(clamp(ow / texel, 16, 384));
    const bh = Math.round(clamp(oh / texel, 16, 384));

    // Downscaled video buffer: 128 px on the long side; large videos go through 512 px first (less shimmer)
    const land = w >= h;
    const sw = land ? 128 : Math.max(8, Math.round((128 * w) / h));
    const sh = land ? Math.max(8, Math.round((128 * h) / w)) : 128;
    const vMax = Math.max(video.videoWidth, video.videoHeight);
    const twoStep = vMax > 128 * 8;
    const pw = w + 2 * margin;
    const ph = h + 2 * margin;
    const minF = margin > 0 ? -Math.min(h / 2 / margin, w / 2 / margin) : 0;

    geo = {
      sw,
      sh,
      mw: twoStep ? sw * 4 : 0,
      mh: twoStep ? sh * 4 : 0,
      bw,
      bh,
      sigma: sigma / texel,
      area: [(pad - margin) / ow, (pad - margin) / oh, pw / ow, ph / oh],
      scale: [1 + (rings * stepPx) / w, 1 + (rings * stepPx) / h],
      step: [stepPx / w, stepPx / h],
      maxRing: rings + 2,
      marg: [margin / pw, margin / ph],
      fade: [clamp(S.fadeStart / 100, minF, 0.99), 16 / (S.fadeCurve * 0.64)],
    };

    const cs = renderer.canvas.style;
    cs.width = bw + "px";
    cs.height = bh + "px";
    cs.transform = `translate(${(x - pad).toFixed(1)}px, ${(y - pad).toFixed(1)}px) scale(${(ow / bw).toFixed(4)}, ${(oh / bh).toFixed(4)})`;
    if (renderer.cssFilter) {
      cs.filter = cs.webkitFilter =
        `blur(${(sigma / texel).toFixed(2)}px) contrast(${S.contrast}%) brightness(${S.brightness}%) saturate(${S.saturation}%)`;
    }

    if (renderer.setGeometry(geo)) {
      needFull = true;
      queueRedraw();
    } else if (!drawing) {
      renderer.post(); // apply setting changes immediately, even while paused
    }
  }

  // ───────────────────────── Render loop ─────────────────────────
  function restartLoop() {
    stopLoop();
    if (!video || !renderer) return;
    running = true;
    schedule();
  }

  function stopLoop() {
    running = false;
    clearTimeout(sleepTimer);
    sleepTimer = 0;
    if (!frameReq) return;
    if (usingRVFC && video && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(frameReq);
    else cancelAnimationFrame(frameReq);
    frameReq = 0;
  }

  function schedule() {
    if (!running || !video) return;
    usingRVFC = typeof video.requestVideoFrameCallback === "function";
    frameReq = usingRVFC ? video.requestVideoFrameCallback(tick) : requestAnimationFrame(tick);
  }

  // Waking up for every video frame (60 times a second for 60 fps videos) costs about 5% of a CPU
  // core in Safari even without drawing, so sleep until shortly before the next draw is due and
  // only then wait for a video frame. The margin covers one frame of a 60 fps video plus timer slack.
  function scheduleAfter(ms) {
    if (ms <= 0) {
      schedule();
      return;
    }
    sleepTimer = setTimeout(() => {
      sleepTimer = 0;
      schedule();
    }, ms);
  }

  function tick(now) {
    frameReq = 0;
    if (!running) return;
    // Stop the loop while nothing that uses it is on screen (it restarts when visible again)
    if (document.hidden || (!inView && !washVisible())) {
      running = false;
      trimRenderer();
      return;
    }
    // If drawing gets expensive, back off so the main thread stays under about a third of its time
    // (smooth motion matters more than a few % of CPU; this only protects slow machines).
    // With only the comments on screen, the colors are updated at the slower wash rate.
    const interval = Math.max(inView ? 1000 / S.fps : WASH_MS, costAvg * 3);
    try {
      // A few ms of slack: frame callbacks jitter, and skipping one at the video's own rate shows
      if (now - lastDraw >= interval - 4) drawFrame(now);
    } finally {
      // Re-arm even if something threw, so one bad frame cannot end the loop
      if (running) scheduleAfter(interval - (performance.now() - lastDraw) - 20);
    }
  }

  function trimRenderer() {
    if (renderer && renderer.trim) renderer.trim();
  }

  function queueRedraw() {
    if (redrawQueued) return;
    redrawQueued = true;
    requestAnimationFrame(() => {
      redrawQueued = false;
      drawNow();
    });
  }

  function drawNow() {
    drawFrame(performance.now());
  }

  // A renderer threw while drawing: WebGPU hands over to WebGL, the others keep trying
  function rendererFailed(e) {
    console.warn("[Ambient Light] Drawing failed.", e);
    if (renderer && renderer.kind === "WebGPU" && !renderer.failed) {
      renderer.failed = true;
      gpuDisabled = true;
      setTimeout(rebuildRenderer);
    }
  }

  function drawFrame(now) {
    if (drawing || !video || !renderer || video.readyState < 2 || !video.videoWidth) return;
    if (!geo) layout();
    if (!geo) return;
    drawing = true;
    const r = renderer;
    const t0 = performance.now();
    try {
      if (!renderer.upload(video)) return;

      if (S.barDetection && (needFull || now - lastDetect > 1500)) {
        lastDetect = now;
        const r = renderer.detect();
        if (r) detectBars(r.data, r.flipY);
      }

      // Smooth motion: blend over the previous result (corrected for the frame rate)
      const dt = Math.min(250, Math.max(1, now - lastDraw));
      const keep = needFull || !S.smoothing ? 0 : Math.pow(Math.min(0.95, S.smoothing / 100), dt / 33.3);
      renderer.accumulate(1 - keep);
      // The glow around the player is skipped while it is off-screen (only the comments need colors)
      if (inView) renderer.post();
      if (washVisible() && (needFull || now - lastWash >= WASH_MS)) {
        lastWash = now;
        updateWash();
      }
      needFull = false;
      lastDraw = now;
      if (!box.classList.contains("ambl-ready")) box.classList.add("ambl-ready");
    } catch (e) {
      rendererFailed(e);
    } finally {
      // WebGPU: submit whatever is still queued and close the video frame, also after an early return
      if (r.endUpdate) {
        try {
          r.endUpdate();
        } catch (e) {
          rendererFailed(e);
        }
      }
      drawing = false;
      // A paused video gets no later frame callbacks, so the full-size copy made by this single
      // redraw (seeked, loadeddata, visibilitychange...) would stay in memory until the next one
      if (video && video.paused) trimRenderer();
      costAvg = costAvg * 0.9 + (performance.now() - t0) * 0.1;
    }
  }

  // ───────────────────────── Black bar detection ─────────────────────────
  function resetCrop() {
    if (crop.t || crop.b || crop.l || crop.r) {
      crop = { t: 0, b: 0, l: 0, r: 0 };
      layout();
    }
  }

  function detectBars(d, flipY) {
    const W = DET_W;
    const H = DET_H;
    const TH = 24;
    const isDark = (x, y) => {
      const i = ((flipY ? H - 1 - y : y) * W + x) * 4;
      return d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114 < TH;
    };
    const rowDark = (y) => {
      let lit = 0;
      for (let x = 0; x < W; x++) if (!isDark(x, y) && ++lit > W * 0.04) return false;
      return true;
    };
    const colDark = (x) => {
      let lit = 0;
      for (let y = 0; y < H; y++) if (!isDark(x, y) && ++lit > H * 0.04) return false;
      return true;
    };

    // Keep the previous result while the whole frame is dark (fades etc.)
    if (rowDark(H >> 1) || colDark(W >> 1)) return;

    const maxR = Math.floor(H * 0.35);
    const maxC = Math.floor(W * 0.35);
    let t = 0, b = 0, l = 0, r = 0;
    while (t < maxR && rowDark(t)) t++;
    while (b < maxR && rowDark(H - 1 - b)) b++;
    while (l < maxC && colDark(l)) l++;
    while (r < maxC && colDark(W - 1 - r)) r++;

    const next = { t: t / H, b: b / H, l: l / W, r: r / W };
    const changed = ["t", "b", "l", "r"].some((k) => Math.abs(next[k] - crop[k]) > 0.001);
    if (changed) {
      crop = next;
      layout();
    }
  }

  // ───────────────────────── UI strings ─────────────────────────
  // The panel follows YouTube's interface language: Korean for ko, English otherwise.
  const STRINGS = {
    en: {
      title: "Ambient Light",
      enabled: "Enabled",
      secLight: "AMBIENT LIGHT",
      blur: "Blur",
      edge: "Edge size",
      spread: "Spread",
      fadeStart: "Spread fade start",
      fadeCurve: "Spread fade curve",
      smoothing: "Smooth motion",
      secFilters: "FILTERS",
      brightness: "Brightness",
      contrast: "Contrast",
      saturation: "Saturation",
      secPage: "PAGE",
      forceDark: "Use dark theme",
      headerTransparent: "Transparent header at the top",
      searchClear: "Glow through the search bar",
      readability: "Readability boost",
      commentsGlow: "Glow on the comments",
      barDetection: "Remove black bars",
      secPerf: "PERFORMANCE",
      fps: "Frame rate limit",
      webgl: "GPU acceleration",
      webgpu: "Use WebGPU (lighter than WebGL)",
      crossfade: "Crossfade between updates (WebGPU)",
      reset: "Reset to defaults",
      renderer: "Renderer: ",
      copying: "copying video frames",
      hint: "Press A to toggle the glow, Shift+A to open these settings.",
      button: "Ambient light settings",
    },
    ko: {
      title: "Ambient Light",
      enabled: "사용",
      secLight: "앰비언트 라이트",
      blur: "블러",
      edge: "가장자리 크기",
      spread: "퍼짐",
      fadeStart: "퍼짐 페이드 시작",
      fadeCurve: "퍼짐 페이드 곡선",
      smoothing: "부드러운 움직임",
      secFilters: "필터",
      brightness: "밝기",
      contrast: "대비",
      saturation: "채도",
      secPage: "페이지",
      forceDark: "다크 테마로 보기",
      headerTransparent: "맨 위에서 헤더 투명하게",
      searchClear: "검색창에도 빛 비치기",
      readability: "가독성 보정",
      commentsGlow: "댓글창에도 빛 비치기",
      barDetection: "검은 띠 제거",
      secPerf: "성능",
      fps: "프레임 제한",
      webgl: "GPU 가속",
      webgpu: "WebGPU 사용 (WebGL보다 가벼움)",
      crossfade: "업데이트 사이 크로스페이드 (WebGPU)",
      reset: "기본값으로",
      renderer: "렌더러: ",
      copying: "영상 프레임 복사 중",
      hint: "A 키로 켜고 끄고, Shift+A로 이 설정 창을 열고 닫아요.",
      button: "앰비언트 라이트 설정",
    },
  };

  function tr(key) {
    const lang = (root.lang || navigator.language || "en").toLowerCase().startsWith("ko") ? "ko" : "en";
    return STRINGS[lang][key];
  }

  // ───────────────────────── Settings UI ─────────────────────────
  const SVG_NS = "http://www.w3.org/2000/svg";
  let button = null;
  let panel = null;
  let statusEl = null;
  const inputs = {};

  function svgIcon() {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("fill", "#fff");
    path.setAttribute(
      "d",
      "M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10Zm0-5 1.2 3h-2.4L12 2Zm0 20-1.2-3h2.4L12 22ZM2 12l3-1.2v2.4L2 12Zm20 0-3 1.2v-2.4L22 12ZM4.9 4.9l3 1.3-1.7 1.7-1.3-3Zm14.2 14.2-3-1.3 1.7-1.7 1.3 3Zm0-14.2-1.3 3-1.7-1.7 3-1.3ZM4.9 19.1l1.3-3 1.7 1.7-3 1.3Z"
    );
    svg.appendChild(path);
    return svg;
  }

  function ensureButton(p) {
    if (!p) return;
    const controls = p.querySelector(".ytp-right-controls");
    if (!controls) return;
    if (!button) {
      button = document.createElement("button");
      button.id = "ambl-btn";
      button.className = "ytp-button";
      button.title = tr("button") + " (Shift+A)";
      button.setAttribute("aria-label", tr("button"));
      button.appendChild(svgIcon());
      button.addEventListener("click", (e) => {
        e.stopPropagation();
        togglePanel();
      });
    }
    if (button.parentElement !== controls) controls.insertBefore(button, controls.firstChild);
    if (!panel) buildPanel();
    if (panel.parentElement !== p) p.appendChild(panel);
    button.classList.toggle("ambl-off", !S.enabled);
  }

  function togglePanel(force) {
    if (!panel) return;
    panel.classList.toggle("ambl-open", force);
    if (panel.classList.contains("ambl-open")) updateStatus();
  }


  function updateStatus() {
    if (!statusEl) return;
    const copying = renderer && renderer.copying && renderer.copying();
    statusEl.textContent = renderer ? tr("renderer") + renderer.kind + (copying ? " (" + tr("copying") + ")" : "") : "";
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function onChange(save = true) {
    if (save) saveSettings();
    ensure();
    lastRect = "";
    layout();
  }

  function addSection(parent, label) {
    parent.appendChild(el("div", "ambl-section", label));
  }

  function addSlider(parent, key, label, step, unit) {
    const [min, max] = LIMITS[key];
    const row = el("div", "ambl-row");
    const lab = el("div", "ambl-label");
    const fmt = (v) => v + (unit || "");
    const val = el("span", null, fmt(S[key]));
    lab.append(el("span", null, label), val);
    const input = el("input");
    input.type = "range";
    input.min = min;
    input.max = max;
    input.step = step;
    input.value = S[key];
    input.addEventListener("input", () => {
      S[key] = parseFloat(input.value);
      val.textContent = fmt(S[key]);
      onChange();
    });
    inputs[key] = {
      sync: () => {
        input.value = S[key];
        val.textContent = fmt(S[key]);
      },
    };
    row.append(lab, input);
    parent.appendChild(row);
  }

  function addCheck(parent, key, label, after) {
    const row = el("label", "ambl-check");
    const input = el("input");
    input.type = "checkbox";
    input.checked = !!S[key];
    input.addEventListener("change", () => {
      S[key] = input.checked;
      if (after) after();
      onChange();
    });
    inputs[key] = { sync: () => (input.checked = !!S[key]) };
    row.append(input, el("span", null, label));
    parent.appendChild(row);
  }

  function buildPanel() {
    panel = el("div");
    panel.id = "ambl-panel";
    // Keep clicks and keys inside the panel away from the player (play/pause, shortcuts)
    ["click", "dblclick", "mousedown", "pointerdown", "keydown", "keyup", "wheel"].forEach((ev) =>
      panel.addEventListener(ev, (e) => e.stopPropagation(), { passive: true })
    );

    panel.appendChild(el("div", "ambl-title", tr("title")));
    addCheck(panel, "enabled", tr("enabled"));

    addSection(panel, tr("secLight"));
    addSlider(panel, "blur", tr("blur"), 1, "%");
    addSlider(panel, "edge", tr("edge"), 1, "%");
    addSlider(panel, "spread", tr("spread"), 1, "%");
    addSlider(panel, "fadeStart", tr("fadeStart"), 1, "%");
    addSlider(panel, "fadeCurve", tr("fadeCurve"), 1, "%");
    addSlider(panel, "smoothing", tr("smoothing"), 5, "%");

    addSection(panel, tr("secFilters"));
    addSlider(panel, "brightness", tr("brightness"), 1, "%");
    addSlider(panel, "contrast", tr("contrast"), 1, "%");
    addSlider(panel, "saturation", tr("saturation"), 1, "%");

    addSection(panel, tr("secPage"));
    addCheck(panel, "forceDark", tr("forceDark"));
    addCheck(panel, "headerTransparent", tr("headerTransparent"));
    addCheck(panel, "searchClear", tr("searchClear"));
    addSlider(panel, "readability", tr("readability"), 5, "%");
    addSlider(panel, "commentsGlow", tr("commentsGlow"), 5, "%");
    addCheck(panel, "barDetection", tr("barDetection"), () => {
      if (!S.barDetection) resetCrop();
    });

    addSection(panel, tr("secPerf"));
    addSlider(panel, "fps", tr("fps"), 5, " fps");
    addCheck(panel, "webgl", tr("webgl"), () => setTimeout(rebuildRenderer));
    addCheck(panel, "webgpu", tr("webgpu"), () => setTimeout(rebuildRenderer));
    addCheck(panel, "crossfade", tr("crossfade"));

    const reset = el("button", "ambl-reset", tr("reset"));
    reset.addEventListener("click", () => {
      const glChanged = S.webgl !== DEFAULTS.webgl || S.webgpu !== DEFAULTS.webgpu;
      S = Object.assign({}, DEFAULTS);
      Object.values(inputs).forEach((i) => i.sync());
      resetCrop();
      if (glChanged) rebuildRenderer();
      onChange();
    });
    panel.appendChild(reset);
    statusEl = el("div", "ambl-hint");
    panel.appendChild(statusEl);
    panel.appendChild(el("div", "ambl-hint", tr("hint")));
    updateStatus();
  }

  function setEnabled(on) {
    S.enabled = on;
    saveSettings();
    if (inputs.enabled) inputs.enabled.sync();
    ensure();
  }

  // ───────────────────────── Events ─────────────────────────
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.code !== "KeyA" || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const t = (e.composedPath && e.composedPath()[0]) || e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (!isWatchPage()) return;
      // A: toggle the glow, Shift+A: open/close the settings panel
      if (e.shiftKey) {
        ensureButton(document.querySelector("ytd-watch-flexy:not([hidden]) #movie_player"));
        togglePanel();
      } else {
        setEnabled(!S.enabled);
      }
    },
    true
  );

  document.addEventListener("click", (e) => {
    if (panel && panel.classList.contains("ambl-open") && !panel.contains(e.target) && !(button && button.contains(e.target))) {
      togglePanel(false);
    }
  });

  // While scrolling only the header state is updated (passive, no layout work)
  window.addEventListener("scroll", updateAtTop, { passive: true });

  // YouTube SPA navigation and layout changes (theater mode etc.)
  ["yt-navigate-finish", "yt-page-data-updated", "fullscreenchange", "webkitfullscreenchange"].forEach((ev) =>
    document.addEventListener(ev, () => setTimeout(ensure, 50))
  );
  window.addEventListener("resize", () => layout());
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) trimRenderer();
    if (!document.hidden && video) {
      needFull = true;
      drawNow();
      restartLoop();
    }
  });

  // Pick up setting changes made in other tabs
  window.addEventListener("storage", (e) => {
    if (e.key !== STORE_KEY) return;
    const prevGL = S.webgl + "," + S.webgpu;
    S = loadSettings();
    Object.values(inputs).forEach((i) => i.sync());
    if (prevGL !== S.webgl + "," + S.webgpu) rebuildRenderer();
    onChange(false);
  });

  setInterval(ensure, 1000);
  ensure();
})();
