#!/usr/bin/env node
/**
 * design-lint — deterministic, no-LLM design anti-pattern detector.
 *
 * Why this exists: an LLM "review my design" pass is non-reproducible and drifts.
 * The same anti-pattern list enforced by a pure function is a real gate: identical
 * input → identical verdict, zero tokens, runnable in CI. This is the high-leverage
 * half of the impeccable "anti-pattern ban list" — the list as a *detector*, not a prompt.
 *
 * Input: one or more standalone HTML files (e.g. prototype/*.html) and, optionally, the
 * project's allowed token set for token-hygiene checks — preferably --token-source <css> (the
 * real declarations) and otherwise --tokens DESIGN-TOKENS.md (whole-document scrape, kept for
 * compatibility and labelled structured:false; see the allow-set section below for why that
 * distinction is part of the verdict).
 * Output: JSON report to stdout (+ optional --md), exit code 1 if any error-severity
 * detector fails (so it can gate a pipeline), 0 otherwise.
 *
 * NOTE: the 48 detectors in references/detectors.md run on HTML files / --observed. The --capture
 * detectors further down need an external render probe that is NOT bundled here; without --capture they never run. Each is a
 * pure function (harvest, ctx) => Finding[]. No external deps —
 * regex detectors parse <style>/style="" blocks (standalone-HTML scope). Group A detectors
 * (contrast D-COLOR-05/06, box-model D-A11Y-02/D-SPACE-03, structure D-LAYOUT-03/04, runtime
 * overflow D-LAYOUT-08~11) consume ctx.observed — per-element computed-style observations the
 * SKILL.md collects in-browser via OBSERVE_SNIPPET (live-URL path). When ctx.observed is empty
 * they skip (same skip-don't-FP contract as token hygiene). Color-only-state detection (the
 * former D-A11Y-03) was DROPPED, not deferred — do not re-add: it needs DOM child content,
 * underivable from CSS/computed style alone, so any implementation would false-positive and
 * break the deterministic gate — see detectors.md.
 *
 * D-LAYOUT-08~11 (runtime overflow/clip/overlap) are the "works but looks broken after
 * interaction" gate: viewport-fixed (1280×800, same as all Group A) so they only catch
 * desktop-viewport breakage, not mobile-only clipping — see detectors.md. D-LAYOUT-11 (sibling
 * overlap) is low-confidence (overlap can be intentional — badges, stacked cards) so it only
 * runs under --strict and defaults off. --gate-runtime opt-in escalates document-level
 * (html/body) horizontal overflow from D-LAYOUT-08 to error — that specific case is close to
 * always a real bug (whole-page horizontal scroll), everything else stays warn to protect the
 * zero-false-positive contract (see detectors.md for the sr-only / overflow-x:auto exemptions
 * this required). A `D-MOTION-06` for `transition:all` was considered and rejected — D-MOTION-03
 * (nonCompositedMotion) already flags it; adding a second id would just duplicate findings.
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// ---------- tiny CSS harvesting (regex; standalone-HTML scope) ----------
function harvest(html) {
  const styleBlocks = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join("\n");
  const inline = [...html.matchAll(/style\s*=\s*"([^"]*)"/gi)].map(m => m[1]).join(";\n");
  // strip CSS comments so rule-block/selector parsing isn't polluted by /* ... */ text
  const css = (styleBlocks + "\n" + inline).replace(/\/\*[\s\S]*?\*\//g, "");
  const rootVars = {};
  for (const m of css.matchAll(/--([\w-]+)\s*:\s*([^;}\n]+)/g)) rootVars["--" + m[1].trim()] = m[2].trim();
  const decls = [...css.matchAll(/([\w-]+)\s*:\s*([^;}{]+)\s*[;}]/g)].map(m => ({ prop: m[1].toLowerCase().trim(), val: m[2].trim() }));
  return { css, rootVars, decls };
}

const HEX = /#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})\b/g;
const norm = h => { h = h.toLowerCase(); return h.length === 4 ? "#" + [...h.slice(1)].map(c => c + c).join("") : h; };
const isVarRef = v => /var\(\s*--/.test(v);
const rgbOf = hex => { const c = norm(hex); if (c.length !== 7) return null; return { r: parseInt(c.slice(1, 3), 16), g: parseInt(c.slice(3, 5), 16), b: parseInt(c.slice(5, 7), 16) }; };
// vivid accent: high chroma, not near-gray/white/black (so neutrals/surfaces don't read as accents)
const isSaturated = ({ r, g, b }) => { const mx = Math.max(r, g, b), mn = Math.min(r, g, b); return (mx - mn) > 60 && mx > 40 && mn < 235; };
// WCAG relative luminance + contrast ratio (sRGB linearization)
const relLum = hex => { const c = norm(hex); const v = [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255).map(x => x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
const contrastRatio = (h1, h2) => { const a = relLum(h1), b = relLum(h2), hi = Math.max(a, b), lo = Math.min(a, b); return (hi + 0.05) / (lo + 0.05); };
// runtime-overflow helpers (D-LAYOUT-08~11): sr-only pattern (1x1 clipped text) is legitimate WCAG,
// not a clip bug; overflow-x:auto/scroll is an intentional scroll container (carousel/code block).
const srOnly = o => o.w <= 1 && o.h <= 1;
const isScrollContainer = o => /^(auto|scroll)$/.test(o.overflowX || "");

// ---------- detectors: pure (css/decls/ctx) => Finding[] ----------
// severity: "error" gates the pipeline; "warn" reports only.
const DETECTORS = [
  // ---- COLOR ----
  function colorCount({ decls }, ctx) {
    const colors = new Set();
    for (const d of decls) if (/color|background|fill|stroke|border/.test(d.prop))
      for (const h of d.val.matchAll(HEX)) colors.add(norm(h[0]));
    const limit = ctx.thresholds.maxDistinctColors;
    return colors.size > limit
      ? [{ id: "D-COLOR-01", severity: "warn", msg: `distinct hard-coded colors ${colors.size} > ${limit}`, evidence: [...colors].slice(0, 12).join(" ") }]
      : [];
  },
  function tokenHygieneColor({ decls }, ctx) {
    if (!ctx.tokenColors.size) return []; // no DESIGN-TOKENS.md → skip, don't false-positive
    const offenders = [];
    for (const d of decls) if (/color|background|fill|stroke/.test(d.prop) && !isVarRef(d.val))
      for (const h of d.val.matchAll(HEX)) if (!ctx.tokenColors.has(norm(h[0]))) offenders.push(norm(h[0]));
    return offenders.length
      ? [{ id: "D-COLOR-02", severity: "error", msg: `hard-coded colors not in DESIGN-TOKENS.md (token hygiene): ${[...new Set(offenders)].length} unique`, evidence: [...new Set(offenders)].slice(0, 10).join(" ") }]
      : [];
  },
  function textGradient({ css }) {
    return /background-clip\s*:\s*text|-webkit-background-clip\s*:\s*text/.test(css)
      ? [{ id: "D-COLOR-03", severity: "warn", msg: "gradient-on-text (background-clip:text) — common AI-default tell", evidence: "background-clip:text" }] : [];
  },
  function aiDefaultBeige({ decls }) {
    // cream/sand/beige page backgrounds: high R≈G, low-ish B, all high — the "AI beige" tell
    const hits = [];
    for (const d of decls) if (/background/.test(d.prop)) for (const h of d.val.matchAll(HEX)) {
      const c = norm(h[0]), r = parseInt(c.slice(1, 3), 16), g = parseInt(c.slice(3, 5), 16), b = parseInt(c.slice(5, 7), 16);
      if (r > 230 && g > 220 && b > 195 && b < g && (r - b) > 12 && (r - b) < 55) hits.push(c);
    }
    return hits.length ? [{ id: "D-AIDEFAULT-01", severity: "warn", msg: "cream/sand/beige background (generic AI-default palette)", evidence: [...new Set(hits)].join(" ") }] : [];
  },

  // ---- TYPOGRAPHY ----
  function fontFamilyCount({ decls }, ctx) {
    const fams = new Set();
    for (const d of decls) if (d.prop === "font-family" || d.prop === "font") {
      const first = d.val.split(",")[0].replace(/['"]/g, "").trim().toLowerCase();
      if (first && !/inherit|initial|unset/.test(first)) fams.add(first);
    }
    return fams.size > ctx.thresholds.maxFontFamilies
      ? [{ id: "D-TYPE-01", severity: "warn", msg: `distinct font families ${fams.size} > ${ctx.thresholds.maxFontFamilies}`, evidence: [...fams].join(" / ") }] : [];
  },
  function systemFontPrimary({ decls }) {
    const hits = [];
    for (const d of decls) if (d.prop === "font-family") {
      const first = d.val.split(",")[0].replace(/['"]/g, "").trim().toLowerCase();
      if (/^(system-ui|-apple-system|sans-serif|serif|arial|helvetica)$/.test(first)) hits.push(d.val.trim());
    }
    return hits.length ? [{ id: "D-TYPE-02", severity: "warn", msg: "system font as primary display face (templated default look)", evidence: hits[0] }] : [];
  },
  function uppercaseEyebrow({ css }) {
    // text-transform:uppercase + wide letter-spacing = the "tracked eyebrow" cliché
    const m = /text-transform\s*:\s*uppercase/.test(css) && /letter-spacing\s*:\s*(0?\.\d+|[1-9])/.test(css);
    return m ? [{ id: "D-AIDEFAULT-02", severity: "warn", msg: "uppercase + wide letter-spacing eyebrow (overused AI-default tell)", evidence: "text-transform:uppercase + letter-spacing" }] : [];
  },

  // ---- SPACING / SHAPE ----
  function offGridSpacing({ decls }, ctx) {
    const base = ctx.thresholds.spacingBase; // 4 by default
    const off = new Set();
    for (const d of decls) if (/margin|padding|gap/.test(d.prop))
      for (const m of d.val.matchAll(/(\d+(?:\.\d+)?)px/g)) {
        const px = parseFloat(m[1]);
        if (px > 0 && px % base !== 0 && !(base === 4 && px % 4 === 0)) off.add(px + "px");
      }
    return off.size > ctx.thresholds.maxOffGrid
      ? [{ id: "D-SPACE-01", severity: "warn", msg: `off-grid spacing values (not multiples of ${base}px): ${off.size}`, evidence: [...off].slice(0, 12).join(" ") }] : [];
  },
  function radiusScale({ decls }, ctx) {
    const radii = new Set();
    for (const d of decls) if (/border-radius|^border$/.test(d.prop))
      for (const m of d.val.matchAll(/(\d+(?:\.\d+)?)(px|rem)/g)) radii.add(m[1] + m[2]);
    return radii.size > ctx.thresholds.maxRadii
      ? [{ id: "D-SHAPE-01", severity: "warn", msg: `distinct corner radii ${radii.size} > ${ctx.thresholds.maxRadii} (shape inconsistency)`, evidence: [...radii].join(" ") }] : [];
  },

  // ---- LAYOUT / EFFECT ----
  function glassmorphism({ css }) {
    const n = [...css.matchAll(/backdrop-filter\s*:\s*blur/gi)].length;
    return n >= 2 ? [{ id: "D-LAYOUT-01", severity: "warn", msg: `glassmorphism (backdrop-filter:blur) used ${n}× — AI-default when unmotivated`, evidence: `${n} blurred surfaces` }] : [];
  },
  function shadowDepth({ decls }, ctx) {
    const shadows = new Set();
    for (const d of decls) if (d.prop === "box-shadow" && !isVarRef(d.val)) shadows.add(d.val.replace(/\s+/g, " ").trim());
    return shadows.size > ctx.thresholds.maxShadows
      ? [{ id: "D-EFFECT-01", severity: "warn", msg: `distinct ad-hoc box-shadows ${shadows.size} > ${ctx.thresholds.maxShadows} (no shadow scale)`, evidence: [...shadows].slice(0, 3).join(" | ") }] : [];
  },
  function shadowTokenHygiene({ decls }, ctx) {
    if (!ctx.tokenColors.size && !ctx.tokenPx.size) return []; // no DESIGN-TOKENS.md → skip
    const off = [];
    for (const d of decls) if (d.prop === "box-shadow" && d.val !== "none" && !isVarRef(d.val)) off.push(d.val.replace(/\s+/g, " ").trim());
    return off.length
      ? [{ id: "D-EFFECT-02", severity: "warn", msg: `box-shadow hard-coded instead of var(--shadow-*) token: ${off.length}`, evidence: off.slice(0, 2).join(" | ") }] : [];
  },

  // ---- TOKEN HYGIENE (spacing) ----
  function spacingTokenHygiene({ decls }, ctx) {
    if (!ctx.tokenPx.size) return []; // no spacing/px tokens → skip, don't false-positive
    const offenders = new Set();
    for (const d of decls) if (/^(margin|padding|gap|row-gap|column-gap)/.test(d.prop) && !isVarRef(d.val))
      for (const m of d.val.matchAll(/(\d+(?:\.\d+)?)px/g)) {
        const px = parseFloat(m[1]);
        if (px > 0 && !ctx.tokenPx.has(px)) offenders.add(px + "px");
      }
    return offenders.size
      ? [{ id: "D-TOKEN-01", severity: "error", msg: `hard-coded spacing px not in token scale (token hygiene): ${offenders.size} off-scale`, evidence: [...offenders].slice(0, 10).join(" ") }] : [];
  },

  // ---- TYPOGRAPHY (a11y / scale) ----
  function tinyBodyFont({ decls }, ctx) {
    const tiny = new Set();
    for (const d of decls) if (d.prop === "font-size")
      for (const m of d.val.matchAll(/(\d+(?:\.\d+)?)px/g)) { const px = parseFloat(m[1]); if (px > 0 && px < ctx.thresholds.minBodyFontPx) tiny.add(px + "px"); }
    return tiny.size
      ? [{ id: "D-TYPE-07", severity: "error", msg: `font-size below ${ctx.thresholds.minBodyFontPx}px (readability/a11y)`, evidence: [...tiny].join(" ") }] : [];
  },
  function fontWeightCount({ decls }, ctx) {
    const w = new Set();
    for (const d of decls) if (d.prop === "font-weight") { const v = d.val.trim().toLowerCase(); if (!/inherit|initial|unset/.test(v)) w.add(v); }
    return w.size > ctx.thresholds.maxFontWeights
      ? [{ id: "D-TYPE-06", severity: "warn", msg: `distinct font-weights ${w.size} > ${ctx.thresholds.maxFontWeights}`, evidence: [...w].join(" ") }] : [];
  },
  function justifyText({ decls }) {
    const hit = decls.some(d => d.prop === "text-align" && /justify/.test(d.val));
    return hit ? [{ id: "D-TYPE-08", severity: "warn", msg: "text-align:justify (rivers/readability degradation on the web)", evidence: "text-align:justify" }] : [];
  },

  // ---- COLOR (soft) ----
  function pureBlack({ decls }) {
    const hit = [];
    for (const d of decls) if (/color|shadow|border|background/.test(d.prop))
      for (const h of d.val.matchAll(HEX)) if (norm(h[0]) === "#000000") hit.push(d.prop);
    return hit.length ? [{ id: "D-COLOR-07", severity: "warn", msg: "pure #000 used (soft near-black recommended for less harsh contrast)", evidence: [...new Set(hit)].join(" ") }] : [];
  },

  // ---- LAYOUT ----
  function importantSpam({ css }, ctx) {
    const n = [...css.matchAll(/!important/gi)].length;
    return n > ctx.thresholds.maxImportant
      ? [{ id: "D-LAYOUT-07", severity: "warn", msg: `!important used ${n}× > ${ctx.thresholds.maxImportant} (specificity smell)`, evidence: `${n} occurrences` }] : [];
  },

  // ---- MOTION (deterministic emil rules) ----
  function slowMotion({ decls }, ctx) {
    const slow = new Set();
    for (const d of decls) if (/transition|animation/.test(d.prop))
      for (const m of d.val.matchAll(/(\d+(?:\.\d+)?)(ms|s)\b/g)) {
        const ms = m[2] === "s" ? parseFloat(m[1]) * 1000 : parseFloat(m[1]);
        if (ms > ctx.thresholds.maxMotionMs) slow.add(ms + "ms");
      }
    return slow.size
      ? [{ id: "D-MOTION-01", severity: "warn", msg: `transition/animation duration > ${ctx.thresholds.maxMotionMs}ms (sluggish UI)`, evidence: [...slow].slice(0, 5).join(" ") }] : [];
  },
  function reducedMotionMissing({ css }) {
    const hasMotion = /transition\s*:|animation\s*:|@keyframes/.test(css) && /(\d+(?:\.\d+)?)(ms|s)\b/.test(css);
    const hasGuard = /prefers-reduced-motion/.test(css);
    return hasMotion && !hasGuard
      ? [{ id: "D-MOTION-04", severity: "warn", msg: "motion present but no @media (prefers-reduced-motion) guard (a11y)", evidence: "no prefers-reduced-motion" }] : [];
  },

  // ---- A11Y (focus, CSS-block-level — feasible without DOM) ----
  function focusOutlineRemoved({ css }) {
    // Cross-rule-block merge: group all :focus rules by base target (selector minus the :focus
    // pseudo), then judge per target. `:focus{outline:none}` and `:focus{box-shadow}` split across
    // separate blocks for the same element must NOT false-positive — this is error-severity, so a
    // wrong flag blocks the pipeline. Single-block alt still passes (removed & alt collapse to one target).
    const targets = new Map(); // base selector → { removed, hasAlt, sel }
    for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      const selRaw = m[1], body = m[2];
      if (!/:focus/.test(selRaw)) continue;
      const removed = /outline\s*:\s*(none|0)\b/.test(body);
      const hasAlt = /box-shadow\s*:\s*(?!none)[^;]*\S/.test(body)
        || /border(-\w+)?\s*:\s*[^;]*\b(solid|dashed|dotted|double|\d+px)/.test(body)
        || /outline\s*:\s*[^;]*\b(solid|dashed|dotted|\d+px)/.test(body);
      for (const part of selRaw.split(",")) {
        if (!/:focus/.test(part)) continue;
        const base = part.replace(/:focus(-visible|-within)?/g, "").trim();
        const t = targets.get(base) || { removed: false, hasAlt: false, sel: part.trim() };
        t.removed = t.removed || removed;
        t.hasAlt = t.hasAlt || hasAlt;
        targets.set(base, t);
      }
    }
    const hits = [...targets.values()].filter(t => t.removed && !t.hasAlt).map(t => t.sel);
    return hits.length
      ? [{ id: "D-A11Y-01", severity: "error", msg: "focus outline removed with no visible alternative (keyboard a11y)", evidence: hits.slice(0, 4).join(", ") }] : [];
  },

  // ---- COLOR (accent discipline) ----
  function competingAccent({ decls }) {
    // distinct raw saturated colors applied as accents (token-defs/var-refs/gradients excluded → only ad-hoc accents)
    const accents = new Set();
    for (const d of decls) {
      if (d.prop.startsWith("--")) continue;            // palette definitions are legitimate
      if (!/^(color|background|background-color|border|border-color|fill|stroke)$/.test(d.prop)) continue;
      if (isVarRef(d.val) || /gradient/i.test(d.val)) continue; // var() = disciplined; gradients → D-COLOR-08
      for (const h of d.val.matchAll(HEX)) { const c = rgbOf(h[0]); if (c && isSaturated(c)) accents.add(norm(h[0])); }
    }
    return accents.size >= 2
      ? [{ id: "D-COLOR-04", severity: "warn", msg: `competing saturated accent colors ${accents.size} (no single accent discipline)`, evidence: [...accents].slice(0, 8).join(" ") }] : [];
  },
  function rainbowGradient({ decls }) {
    const hits = [];
    for (const d of decls) {
      if (!/gradient/i.test(d.val)) continue;
      const stops = new Set();
      for (const h of d.val.matchAll(HEX)) { const c = rgbOf(h[0]); if (c && isSaturated(c)) stops.add(norm(h[0])); }
      if (stops.size >= 3) hits.push([...stops].join(","));
    }
    return hits.length
      ? [{ id: "D-COLOR-08", severity: "warn", msg: "oversaturated multi-hue gradient (rainbow) — 3+ vivid stops", evidence: hits[0] }] : [];
  },

  // ---- TYPOGRAPHY (scale / leading) ----
  function typeScaleSprawl({ decls }, ctx) {
    const sizes = new Set();
    for (const d of decls) if (d.prop === "font-size")
      for (const m of d.val.matchAll(/(\d+(?:\.\d+)?)px/g)) sizes.add(parseFloat(m[1]));
    return sizes.size > ctx.thresholds.maxFontSizes
      ? [{ id: "D-TYPE-03", severity: "warn", msg: `distinct font-size values ${sizes.size} > ${ctx.thresholds.maxFontSizes} (no type scale)`, evidence: [...sizes].sort((a, b) => a - b).map(x => x + "px").join(" ") }] : [];
  },
  function tightLineHeight({ decls }) {
    // only unitless ratios are judgeable without font-size context; px/em/% line-heights are skipped
    const tight = new Set();
    for (const d of decls) if (d.prop === "line-height") {
      const v = d.val.trim();
      if (/^\d*\.?\d+$/.test(v)) { const n = parseFloat(v); if (n > 0 && n < 1.3) tight.add(v); }
    }
    return tight.size
      ? [{ id: "D-TYPE-04", severity: "warn", msg: "unitless line-height < 1.3 (tight leading hurts body readability)", evidence: [...tight].join(" ") }] : [];
  },

  // ---- SPACING / SHAPE / LAYOUT (scale sprawl) ----
  function distinctSpacing({ decls }, ctx) {
    const vals = new Set();
    for (const d of decls) if (/^(margin|padding|gap|row-gap|column-gap)$/.test(d.prop) || /^(margin|padding)-(top|right|bottom|left)$/.test(d.prop))
      for (const m of d.val.matchAll(/(\d+(?:\.\d+)?)px/g)) { const px = parseFloat(m[1]); if (px > 0) vals.add(px); }
    return vals.size > ctx.thresholds.maxDistinctSpacing
      ? [{ id: "D-SPACE-02", severity: "warn", msg: `distinct spacing values ${vals.size} > ${ctx.thresholds.maxDistinctSpacing} (no spacing scale)`, evidence: [...vals].sort((a, b) => a - b).map(x => x + "px").join(" ") }] : [];
  },
  function radiusMixing({ decls }) {
    let round = false, sharp = false;
    for (const d of decls) if (d.prop === "border-radius") {
      const v = d.val.trim();
      if (/50%/.test(v) || /\b\d{4,}px/.test(v)) round = true;   // pill/circle: 50% or 4+ digit px
      if (/^0(px)?$/.test(v)) sharp = true;                       // explicit sharp corner
    }
    return (round && sharp)
      ? [{ id: "D-SHAPE-02", severity: "warn", msg: "mixed radius language: fully-round (pill/circle) coexists with sharp 0-radius (no shape rationale)", evidence: "fully-round + sharp 0" }] : [];
  },
  function borderWidthSprawl({ decls }, ctx) {
    const widths = new Set();
    for (const d of decls) if (/^(border|border-width|border-(top|right|bottom|left)|border-(top|right|bottom|left)-width)$/.test(d.prop))
      for (const m of d.val.matchAll(/(\d+(?:\.\d+)?)px/g)) widths.add(parseFloat(m[1]));
    return widths.size > ctx.thresholds.maxBorderWidths
      ? [{ id: "D-SHAPE-03", severity: "warn", msg: `distinct border widths ${widths.size} > ${ctx.thresholds.maxBorderWidths}`, evidence: [...widths].sort((a, b) => a - b).map(x => x + "px").join(" ") }] : [];
  },
  function sideStripe({ decls }) {
    const hits = [];
    for (const d of decls) if (/^border-(left|right)$/.test(d.prop)) {
      const m = d.val.match(/(\d+(?:\.\d+)?)px/);
      if (m && parseFloat(m[1]) >= 3 && /(solid|dashed|#|rgb|var\()/.test(d.val)) hits.push(d.prop + ":" + d.val.trim());
    }
    return hits.length
      ? [{ id: "D-LAYOUT-02", severity: "warn", msg: "thick side-stripe border (decorative left/right accent cliché)", evidence: hits[0] }] : [];
  },
  function zIndexMagic({ decls }) {
    const magic = new Set();
    for (const d of decls) if (d.prop === "z-index") { const n = parseInt(d.val, 10); if (!isNaN(n) && n >= 100) magic.add(n); }
    return magic.size
      ? [{ id: "D-LAYOUT-05", severity: "warn", msg: "z-index magic numbers (>=100; no layering scale)", evidence: [...magic].sort((a, b) => a - b).join(" ") }] : [];
  },

  // ---- TOKEN HYGIENE (definitions) ----
  function deadToken({ css, rootVars }) {
    const dead = [];
    for (const name of Object.keys(rootVars)) {
      const re = new RegExp("var\\(\\s*" + name + "\\b"); // name chars (a-z0-9-) are regex-literal-safe
      if (!re.test(css)) dead.push(name);
    }
    return dead.length
      ? [{ id: "D-TOKEN-02", severity: "warn", msg: `tokens defined but never referenced via var() (dead tokens): ${dead.length}`, evidence: dead.slice(0, 8).join(" ") }] : [];
  },
  function dupTokenValue({ rootVars }) {
    const byVal = {};
    for (const [name, val] of Object.entries(rootVars)) { const v = val.trim().toLowerCase(); (byVal[v] = byVal[v] || []).push(name); }
    const dups = Object.entries(byVal).filter(([, names]) => names.length >= 2);
    return dups.length
      ? [{ id: "D-TOKEN-03", severity: "warn", msg: `same value under multiple token names (duplicate tokens): ${dups.length}`, evidence: dups.map(([v, n]) => n.join("=") + ":" + v).slice(0, 4).join(" | ") }] : [];
  },
  function rawHexColorTokens({ rootVars }) {
    // a token whose value is a bare hex literal is a color token committed to static hex (no oklch/hsl → scale derivation harder)
    const hexTokens = Object.entries(rootVars).filter(([, val]) => /^#[0-9a-fA-F]{3,8}$/.test(val.trim())).map(([n]) => n);
    return hexTokens.length
      ? [{ id: "D-TOKEN-04", severity: "warn", msg: `color tokens defined as raw hex (oklch/hsl preferred for scale derivation): ${hexTokens.length}`, evidence: hexTokens.slice(0, 8).join(" ") }] : [];
  },

  // ---- MOTION (deterministic emil rules, cont.) ----
  function scaleZeroAppear({ css }) {
    const blocks = [...css.matchAll(/(from|0%)\s*\{([^}]*)\}/gi)];
    return blocks.some(b => /scale\(\s*0\s*[,)]/.test(b[2]))
      ? [{ id: "D-MOTION-02", severity: "warn", msg: "entrance animation starts from scale(0) (pop-in; subtle scale recommended)", evidence: "scale(0) in keyframe start" }] : [];
  },
  function nonCompositedMotion({ decls }) {
    const bad = new Set();
    const NONCOMP = /\b(width|height|top|left|right|bottom|margin|padding|box-shadow|border-width)\b/;
    for (const d of decls) if (/^(transition|transition-property|animation)$/.test(d.prop)) {
      if (/\ball\b/.test(d.val)) bad.add("all");
      const mp = d.val.match(NONCOMP); if (mp) bad.add(mp[1]);
    }
    return bad.size
      ? [{ id: "D-MOTION-03", severity: "warn", msg: "animating non-composited properties (layout/paint; prefer transform/opacity)", evidence: [...bad].join(" ") }] : [];
  },
  function easeInAppear({ css }) {
    return /\bease-in\b(?!-out)/.test(css)
      ? [{ id: "D-MOTION-05", severity: "warn", msg: "ease-in timing (ease-out feels more natural for entrances)", evidence: "ease-in" }] : [];
  },

  // ---- COLOR contrast (Group A: needs computed text/bg pairing from ctx.observed) ----
  function textContrast(_, ctx) {
    const errs = [], warns = [];
    for (const o of ctx.observed) {
      // skip unless we have a real text/bg pair; indeterminate bg → skip (never assume white — error-grade)
      if (!o.text || !o.color || !o.bg || o.bg.indeterminate || !o.bg.value) continue;
      const ratio = contrastRatio(o.color, o.bg.value);
      const fp = o.fontPx || 16, bold = parseInt(o.fontWeight, 10) >= 700;
      const large = fp >= 24 || (fp >= 19 && bold); // WCAG large text: ≥24px, or ≥18.66px bold
      if (large) { if (ratio < 3.0) warns.push({ o, ratio }); }
      else if (ratio < 4.5) errs.push({ o, ratio });
    }
    const ev = arr => arr.slice(0, 4).map(e => `${e.o.color} on ${e.o.bg.value} ${e.ratio.toFixed(2)}:1`).join(" | ");
    const out = [];
    if (errs.length) out.push({ id: "D-COLOR-05", severity: "error", msg: `body text contrast < 4.5:1 (WCAG AA): ${errs.length} element(s)`, evidence: ev(errs) });
    if (warns.length) out.push({ id: "D-COLOR-06", severity: "warn", msg: `large text contrast < 3:1 (WCAG AA large): ${warns.length} element(s)`, evidence: ev(warns) });
    return out;
  },

  // ---- A11Y / SPACING (Group A: box-model from ctx.observed) ----
  function smallTarget(_, ctx) {
    const small = ctx.observed.filter(o => o.interactive && o.w > 0 && o.h > 0 && (o.w < ctx.thresholds.minTargetPx || o.h < ctx.thresholds.minTargetPx));
    return small.length
      ? [{ id: "D-A11Y-02", severity: "warn", msg: `interactive target < ${ctx.thresholds.minTargetPx}px: ${small.length} element(s)`, evidence: small.slice(0, 4).map(o => `${o.tag} ${o.w}x${o.h}`).join(" | ") }] : [];
  },
  function wideTextContainer(_, ctx) {
    const wide = ctx.observed.filter(o => o.text && o.bg && o.maxWidth === "none" && o.w > ctx.thresholds.maxTextWidth);
    return wide.length
      ? [{ id: "D-SPACE-03", severity: "warn", msg: `full-width text, no max-width (measure > ${ctx.thresholds.maxTextWidth}px hurts readability): ${wide.length}`, evidence: wide.slice(0, 4).map(o => `${o.tag} ${o.w}px`).join(" | ") }] : [];
  },

  // ---- LAYOUT (regex: specified px width — computed style can't distinguish px from %) ----
  function fixedPxWidth({ decls }, ctx) {
    const fixed = new Set();
    for (const d of decls) if (d.prop === "width") { const m = d.val.trim().match(/^(\d+(?:\.\d+)?)px$/); if (m && parseFloat(m[1]) >= ctx.thresholds.minFixedWidthPx) fixed.add(m[1] + "px"); }
    return fixed.size
      ? [{ id: "D-LAYOUT-06", severity: "warn", msg: `fixed px width >= ${ctx.thresholds.minFixedWidthPx}px (non-responsive): ${fixed.size}`, evidence: [...fixed].join(" ") }] : [];
  },

  // ---- LAYOUT structure (Group A: DOM repetition from ctx.observed sig — LOW-CONFIDENCE, warn only) ----
  // Only classed elements (sig has non-empty class) count, so generic untagged wrappers don't inflate.
  function heroMetricTemplate(_, ctx) {
    const groups = {};
    for (const o of ctx.observed) if (/\|.+/.test(o.sig) && o.depth <= 3) { const k = o.sig + "@" + o.depth; (groups[k] = groups[k] || []).push(o); }
    const hits = Object.entries(groups).filter(([, arr]) => arr.length === 3); // the "3 identical stat cards" cliché
    return hits.length
      ? [{ id: "D-LAYOUT-03", severity: "warn", msg: "hero-metric template: 3 identical shallow blocks (stat-card cliché) [low-confidence]", evidence: hits.map(([k]) => k).slice(0, 3).join(" ") }] : [];
  },
  function repeatedBlocks(_, ctx) {
    const count = {};
    for (const o of ctx.observed) if (/\|.+/.test(o.sig)) count[o.sig] = (count[o.sig] || 0) + 1;
    const hits = Object.entries(count).filter(([, n]) => n >= ctx.thresholds.maxRepeatedBlocks);
    return hits.length
      ? [{ id: "D-LAYOUT-04", severity: "warn", msg: "repeated identical card blocks (visual monotony) [low-confidence]", evidence: hits.map(([k, n]) => `${k}×${n}`).slice(0, 3).join(" ") }] : [];
  },

  // ---- LAYOUT runtime overflow/clip (Group A: scrollWidth/clientWidth/overflow-x from ctx.observed) ----
  // "works fine, looks broken after render/interaction" gate — not caught by any static-CSS detector above.
  function horizontalOverflow(_, ctx) {
    const hits = ctx.observed.filter(o =>
      o.scrollW != null && o.clientW != null && o.scrollW > o.clientW + 1 && // +1px rounding tolerance
      !srOnly(o) && !isScrollContainer(o) &&
      // overflow:hidden/clip contains its content — nothing spills onto the page. Whether that clip is
      // acceptable (ellipsis/clamp vs silent cut) is D-LAYOUT-09's question, not an overflow. Without
      // this, every ellipsis-truncated label read as "horizontal overflow".
      !(/^(hidden|clip)$/.test(o.overflowX || "") && !/^(html|body)$/.test(o.tag)));
    if (!hits.length) return [];
    const bodyLevel = hits.filter(o => /^(html|body)$/.test(o.tag));
    const severity = (ctx.gateRuntime && bodyLevel.length) ? "error" : "warn";
    return [{ id: "D-LAYOUT-08", severity, msg: `horizontal overflow (scrollWidth>clientWidth): ${hits.length} element(s)${bodyLevel.length ? " incl. document-level (whole-page horizontal scroll)" : ""}`, evidence: hits.slice(0, 4).map(o => `${o.tag} ${o.scrollW}>${o.clientW}`).join(" | ") }];
  },
  function textClippedNoEllipsis(_, ctx) {
    const hits = ctx.observed.filter(o =>
      o.text && o.scrollW != null && o.clientW != null && o.scrollW > o.clientW + 1 &&
      !srOnly(o) && o.overflowX === "hidden" && o.textOverflow !== "ellipsis" &&
      !(o.lineClamp && o.lineClamp !== "none")); // -webkit-line-clamp = intentional multi-line truncation, not a bug
    return hits.length
      ? [{ id: "D-LAYOUT-09", severity: "warn", msg: `text clipped without ellipsis/line-clamp (overflow:hidden, no visible truncation cue): ${hits.length} element(s)`, evidence: hits.slice(0, 4).map(o => `${o.tag} ${o.sig}`).join(" | ") }] : [];
  },
  function interactiveTextOverflow(_, ctx) {
    const hits = ctx.observed.filter(o =>
      o.interactive && o.text && o.scrollW != null && o.clientW != null && o.scrollW > o.clientW + 1 &&
      !srOnly(o) && !isScrollContainer(o));
    return hits.length
      ? [{ id: "D-LAYOUT-10", severity: "warn", msg: `interactive element text exceeds its container (button/link label overflow): ${hits.length} element(s)`, evidence: hits.slice(0, 4).map(o => `${o.tag} ${o.scrollW}>${o.clientW}`).join(" | ") }] : [];
  },
  function siblingOverlap(_, ctx) {
    if (!ctx.strict) return []; // low-confidence (overlap can be intentional — badges/stacked cards); opt-in only
    const cand = ctx.observed.filter(o => o.x != null && o.y != null && o.w > 0 && o.h > 0 && !o.interactive).slice(0, 300);
    const hits = [];
    for (let a = 0; a < cand.length; a++) for (let b = a + 1; b < cand.length; b++) {
      const A = cand[a], B = cand[b];
      if (A.depth !== B.depth) continue; // same nesting depth as a rough sibling proxy
      const ox = Math.max(0, Math.min(A.x + A.w, B.x + B.w) - Math.max(A.x, B.x));
      const oy = Math.max(0, Math.min(A.y + A.h, B.y + B.h) - Math.max(A.y, B.y));
      const minArea = Math.min(A.w * A.h, B.w * B.h);
      if (minArea > 0 && (ox * oy) / minArea > 0.3) hits.push(`${A.tag}×${B.tag}`);
    }
    return hits.length
      ? [{ id: "D-LAYOUT-11", severity: "warn", msg: `possible unintended sibling overlap (--strict, low-confidence — verify visually): ${hits.length} pair(s)`, evidence: hits.slice(0, 4).join(" | ") }] : [];
  },

  // ---- crushed text column (Group A) (seen on a real app at 390px):
  // in a one-line flex/table where every sibling is shrink-0, the one shrinkable cell is squeezed to
  // 16–20px and its text stacks one glyph per line. No overflow, no clip — invisible to D-LAYOUT-08/09.
  // Signature: a text box narrower than 2 glyphs yet taller than 3 lines, holding ≥3 characters.
  function crushedText(_, ctx) {
    const hits = ctx.observed.filter(o => { const w = o.cw ?? o.w, h = o.chh ?? o.h;
      return o.text && o.fontPx && o.tl >= 3 && w > 0 && !srOnly(o) && w < 2 * o.fontPx && h > 3 * 1.2 * o.fontPx; });
    return hits.length
      ? [{ id: "D-LAYOUT-12", severity: "warn", msg: `crushed text column: box narrower than 2 glyphs, text stacked vertically: ${hits.length} element(s)`, evidence: hits.slice(0, 4).map(o => `${o.tag} content ${o.cw ?? o.w}x${o.chh ?? o.h} @${o.fontPx}px`).join(" | ") }] : [];
  },

  // ---- FLATNESS proxies (Group A: computed type/surface from ctx.observed — warn only, never gate) ----
  // "밋밋함" is a taste judgement; these are only its measurable shadows. They report, they never
  // block — the verdict on flatness belongs to screen-critic (L3) against the prototype.
  function flatTypeHierarchy(_, ctx) {
    const txt = ctx.observed.filter(o => o.text && o.fontPx);
    const heads = txt.filter(o => /^h[1-3]$/.test(o.tag)).map(o => o.fontPx);
    const body = txt.filter(o => /^(p|li|td|dd|span|label)$/.test(o.tag)).map(o => o.fontPx).sort((a, b) => a - b);
    if (!heads.length || body.length < 3) return [];
    const med = body[Math.floor(body.length / 2)], top = Math.max(...heads), ratio = top / med;
    return ratio < ctx.thresholds.minHeadingRatio
      ? [{ id: "D-FLAT-01", severity: "warn", msg: `weak type hierarchy: largest h1-h3 / median body = ${ratio.toFixed(2)} (< ${ctx.thresholds.minHeadingRatio}) [proxy]`, evidence: `heading ${top}px · body median ${med}px` }] : [];
  },
  function flatSingleSurface(_, ctx) {
    const txt = ctx.observed.filter(o => o.text && o.bg && !o.bg.indeterminate && o.bg.value);
    if (txt.length < 10) return [];
    const bgs = new Set(txt.map(o => o.bg.value));
    return bgs.size <= 1
      ? [{ id: "D-FLAT-02", severity: "warn", msg: "single surface: every text block sits on the same background (no section/card layering) [proxy]", evidence: [...bgs].join(" ") }] : [];
  },
  function flatSingleWeight(_, ctx) {
    const txt = ctx.observed.filter(o => o.text && o.fontWeight);
    if (txt.length < 10) return [];
    const w = new Set(txt.map(o => String(o.fontWeight)));
    return w.size <= 1
      ? [{ id: "D-FLAT-03", severity: "warn", msg: "single font weight across all text (no emphasis contrast) [proxy]", evidence: [...w].join(" ") }] : [];
  },
];

// ---------- capture detectors: run ONCE per probe capture (route × viewport), not per HTML file ----------
// Input is a capture written by an external render probe (not bundled) (see LAYOUT_SNIPPET / STATE_SNIPPET):
//   { route, vw, base:{meta,rows,regions}, stress:{meta,rows,regions}, states?:{settled,pending,error} }
// The rule the user set: horizontal geometry is FIXED, always — inflating the data must
// not move any region's x or width. Component heights (cards/cells/buttons/sidebars) are fixed too and
// overflow must be contained (scroll/ellipsis/clamp). Page flow may grow, but not explode.
// Default severity is warn; --gate-layout escalates the geometry rules (ALIGN-01, STRESS-01/02/03)
// to error once they have earned it on real projects (detectors.md: precision record).
const near = (d, t) => d > t.alignTol && d <= t.alignNear;
function alignPairs(snap, t) {
  if (!snap || !snap.rows) return [];
  const rows = snap.rows.filter(r => r.n > 0 && r.h > 0 && !r.fixed);
  const out = [];
  for (const edge of ["cl", "cr"]) {
    const vals = rows.filter(r => !r.centered && r[edge] != null);
    // majority edge = the page's container line; report rows that MISS it by a near-miss amount.
    // Large offsets are a layout decision (indent, 2-col); 1–24px is the "almost aligned" bug.
    const freq = {}; for (const r of vals) freq[r[edge]] = (freq[r[edge]] || 0) + 1;
    const ref = +Object.entries(freq).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
    if (Number.isNaN(ref)) continue;
    for (const r of vals) { const d = Math.abs(r[edge] - ref); if (near(d, t)) out.push(`${edge === "cl" ? "left" : "right"} ${r.key}=${r[edge]} vs ${ref} (Δ${d})`); }
  }
  for (const r of rows.filter(r => r.centered)) {
    const d = Math.abs((r.cl + r.cr) / 2 - snap.meta.vw / 2);
    if (near(d, t)) out.push(`center ${r.key} off by ${d.toFixed(1)}px`);
  }
  return out;
}
const CAPTURE_DETECTORS = [
  function sectionAlignment(c, ctx) {
    const t = ctx.thresholds, out = [];
    const base = alignPairs(c.base, t), stress = alignPairs(c.stress, t).filter(p => !base.includes(p));
    const sev = ctx.gateLayout ? "error" : "warn";
    if (base.length) out.push({ id: "D-ALIGN-01", severity: sev, msg: `section edges near-miss the page container line (${t.alignTol}<Δ≤${t.alignNear}px): ${base.length}`, evidence: base.slice(0, 4).join(" | ") });
    if (stress.length) out.push({ id: "D-ALIGN-01", severity: sev, msg: `section edges fall out of line only under inflated data: ${stress.length}`, evidence: stress.slice(0, 4).join(" | ") });
    return out;
  },
  function stressGeometry(c, ctx) {
    if (!c.base || !c.stress || !c.stress.inflated) return []; // nothing inflated → no claim either way
    const t = ctx.thresholds, sev = ctx.gateLayout ? "error" : "warn";
    const B = new Map(c.base.regions.map(r => [r.key, r]));
    const drift = [], grow = [], spill = [];
    for (const s of c.stress.regions) {
      const b = B.get(s.key);
      if (!b || b.tag !== s.tag || b.w === 0) continue;
      if (!s.inScrollX && (Math.abs(s.x - b.x) > t.driftTol || Math.abs(s.w - b.w) > t.driftTol))
        drift.push(`${s.key} x${b.x}→${s.x} w${b.w}→${s.w}`);
      // a component = bounded part whose structure did not change (same descendant count): any height
      // change is text inflation, and the user's rule says that must be absorbed, not pushed outward.
      // divider rows (top/bottom border only) are list flow, not parts: every wrapping <li>
      // grew and flooded this rule. sk missing (pre-2026-10-02 capture) → treated as card (old behaviour).
      const component = ((s.kind === "surface" && s.sk !== "divider") || s.kind === "cell") && s.nd === b.nd;
      if (!component) continue;
      if (s.h - b.h > t.growTol && !/^(auto|scroll)$/.test(s.ovY)) grow.push(`${s.key} h${b.h}→${s.h}`);
      if (s.sh > s.ch + 1 && b.sh <= b.ch + 1 && s.ovY === "visible") spill.push(`${s.key} content ${s.sh}>${s.ch}`);
    }
    const out = [];
    const docX = c.stress.meta.docW > c.stress.meta.vw + 1 && !(c.base.meta.docW > c.base.meta.vw + 1);
    if (drift.length || docX) out.push({ id: "D-STRESS-01", severity: sev, msg: `horizontal geometry moved under inflated data (x/width must stay fixed): ${drift.length} region(s)${docX ? " + whole-page horizontal scroll" : ""}`, evidence: (docX ? [`docW ${c.stress.meta.docW}>${c.stress.meta.vw}`] : []).concat(drift).slice(0, 5).join(" | ") });
    // escalates with --gate-layout since divider rows were carved out (by design, option b:
    // cards·cells·sidebars·headers hold their height; list rows may grow).
    if (grow.length || spill.length) out.push({ id: "D-STRESS-02", severity: sev, msg: `component did not contain inflated content (fixed-height part grew or spilled): grew ${grow.length} · spilled ${spill.length}`, evidence: grow.concat(spill).slice(0, 5).join(" | ") });
    const dH = c.stress.meta.docH - c.base.meta.docH, lim = t.scrollK * c.base.meta.vh;
    if (c.stress.mode === "network" && dH > lim && !c.stress.meta.pager) {
      const lists = c.stress.regions.filter(s => { const b = B.get(s.key); return b && s.kids - b.kids >= 10; }).map(s => `${s.key} ${B.get(s.key).kids}→${s.kids} items`);
      out.push({ id: "D-STRESS-03", severity: sev, msg: `scroll explosion: page grew ${dH}px (> ${t.scrollK}×viewport ${lim}px) with no pagination/load-more/inner scroll`, evidence: lists.slice(0, 3).join(" | ") || `docH ${c.base.meta.docH}→${c.stress.meta.docH}` });
    }
    return out;
  },
  function asyncStates(c) {
    const s = c.states; if (!s) return [];
    const out = [];
    // held>0 is the precondition: server-rendered data never reaches the browser as a request, so
    // its loading state is unobservable here — that is a coverage boundary, not a pass (see L1).
    // requests in flight while the content is already there (SSR/SSG, prefetch) owe no indicator
    if (s.pending && s.pending.held > 0 && !s.pending.busy && (!s.settled || s.pending.textLen < 0.8 * s.settled.textLen))
      out.push({ id: "D-STATE-01", severity: "warn", msg: `${s.pending.held} data request(s) in flight, content missing, no loading indicator (skeleton/spinner/aria-busy/progressbar)`, evidence: `main text ${s.settled ? s.settled.textLen : "?"}→${s.pending.textLen} chars while pending` });
    if (s.error && s.error.failed > 0) {
      // differential: dev servers can mount an overlay host (<nextjs-portal>) on every page for the dev
      // indicator — only a stack/overlay that APPEARS on failure counts, not one present when healthy.
      if (s.error.stack && !(s.settled && s.settled.stack)) out.push({ id: "D-STATE-02", severity: "warn", msg: "API failure surfaces a raw error/stack/dev overlay instead of an error UI", evidence: s.error.stackEvidence || "" });
      else if (!s.error.errorUi && s.settled && s.error.textLen < 0.5 * s.settled.textLen)
        out.push({ id: "D-STATE-02", severity: "warn", msg: `content vanished silently when ${s.error.failed} data request(s) failed (no error message/retry)`, evidence: `main text ${s.settled.textLen}→${s.error.textLen} chars` });
    }
    return out;
  },
];

// ---------- allowed token sets (colors + px scale) ----------
// PROVENANCE IS PART OF THE VERDICT. This set decides what D-COLOR-02 / D-TOKEN-01 (both error)
// call a violation, so where it came from matters. Scraping the whole DESIGN-TOKENS.md — the
// original implementation — reads prose, tables, recipes and "known violations" lists alike, and
// was poisoned in both directions in the field:
//   (A) false negatives — writing a violating value into the doc ("알려진 위반" 절) silently
//       added it to the allow-set: one project went error 9 → 6 with zero fixes, i.e. a measurement
//       collapse that reads as an improvement.
//   (B) false positives — dropping the unit from a table cell (`| --sp-5 | 20 |`) shrank the px
//       scale, so legitimate token values (20px·32px) were reported off-scale.
// Fix: harvest *declarations* from the real token source (--token-source, CSS custom properties),
// or from an explicitly marked region of the doc. Whole-document scraping survives as the
// compatibility path but is labelled structured:false in report.tokenSets so a consumer can see
// which kind of evidence the verdict rests on.
// Severity is deliberately NOT auto-degraded on the unstructured path: silently turning
// error→warn would drop the recorded error count with no detection change — exactly the artifact
// this fix exists to remove. Migrating to --token-source is what restores trustworthy errors.
const MD_TOKENS_REGION = /<!--\s*design-lint:tokens\s*-->([\s\S]*?)<!--\s*\/design-lint:tokens\s*-->/g;
const MD_IGNORE_REGION = /<!--\s*design-lint:ignore\s*-->[\s\S]*?<!--\s*\/design-lint:ignore\s*-->/g;
const PX = /(\d+(?:\.\d+)?)px/g;

const readOr = p => { try { return readFileSync(p, "utf8"); } catch { return null; } };

// CSS custom-property declarations only. Same value shape as the HTML harvester above (value ends
// at ; } or newline) so both paths agree on what a declaration is, and comments are stripped first
// — a hex inside /* ... */ is the same poisoning class as one in prose.
// NOTE: the line-level `design-lint-ignore` marker is NOT honoured here. In CSS sources that
// marker means "legitimate, already-signed-off exception" (a per-line
// approval comment); excluding those lines would flip every legitimised value into a
// D-COLOR-02 error. It applies to the unstructured doc path only.
function declValues(cssText) {
  const out = [];
  for (const m of cssText.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/--([\w-]+)\s*:\s*([^;}\n]+)/g)) out.push(m[2]);
  return out.join("\n");
}

function harvestInto(sets, text) {
  for (const m of text.matchAll(HEX)) sets.colors.add(norm(m[0]));
  for (const m of text.matchAll(PX)) sets.px.add(parseFloat(m[1]));
}

// Precedence: --token-source (declarations) > marked doc region > whole doc (compat).
// An explicit --token-source that cannot be read does NOT fall back to whole-doc scraping — it
// leaves the sets empty so hygiene skips (zero-false-positive contract) and reports `unreadable`.
function buildTokenSets(tokensPath, tokenSourcePaths) {
  const sets = { colors: new Set(), px: new Set(), sources: [], unreadable: [], structured: false };
  for (const p of tokenSourcePaths) {
    const t = readOr(p);
    if (t == null) { sets.unreadable.push(p); continue; }
    harvestInto(sets, declValues(t));
    sets.sources.push("declarations:" + p);
  }
  const md = tokensPath ? readOr(tokensPath) : null;
  if (md == null && tokensPath) sets.unreadable.push(tokensPath);
  // Exclusive, not a union: once a real token source is named, the document must not be able to
  // move the verdict at all — that immunity is the entire point of harvesting declarations.
  if (md != null && !tokenSourcePaths.length) {
    const regions = [...md.matchAll(MD_TOKENS_REGION)].map(m => m[1]);
    if (regions.length) {
      harvestInto(sets, regions.join("\n"));
      sets.sources.push("doc-region:" + tokensPath);
    } else {
      const body = md.replace(MD_IGNORE_REGION, "\n").split("\n")
        .filter(l => !l.includes("design-lint-ignore")).join("\n");
      harvestInto(sets, body);
      sets.sources.push("doc-unstructured:" + tokensPath);
    }
  }
  sets.structured = sets.sources.length > 0 && sets.sources.every(s => !s.startsWith("doc-unstructured:"));
  return sets;
}
// ---------- computed-style observations (Group A: contrast, box-model, structure) ----------
// Array of per-element observations collected in-browser (see OBSERVE_SNIPPET). Empty → Group A
// detectors skip (same false-positive-avoidance contract as token hygiene). DOM order preserved.
function loadObserved(path) {
  if (!path) return [];
  try { const v = JSON.parse(readFileSync(path, "utf8")); return Array.isArray(v) ? v : []; } catch { return []; }
}

// Browser-side collector (string, injected via Playwright browser_evaluate — zero npm dep, mirrors
// ui-plan/extract-tokens COLLECT_SNIPPET). REQUIRES a FIXED viewport (caller sets 1280×800): box
// metrics (w/h/maxWidth/scrollW/clientW/x/y) are viewport-dependent, so determinism holds only
// under a fixed viewport — and mobile-only overflow/clipping is out of scope for the same reason
// (see detectors.md). Effective background walks ancestors and composites alpha;
// background-image/gradient → indeterminate (never assume white — an error-grade contrast
// false-positive would block the pipeline).
// CALLER MUST await document.fonts.ready (a separate browser_evaluate('document.fonts.ready'))
// immediately before injecting this snippet — collecting scrollW/clientW while a web font is
// still swapping in produces a transient false overflow reading (fallback-font metrics differ).
export const OBSERVE_SNIPPET = `(() => {
  const parse = (c) => { const m = c && c.match(/rgba?\\(([\\d.]+)[ ,]+([\\d.]+)[ ,]+([\\d.]+)(?:[ ,/]+([\\d.]+))?\\)/i); if (!m) return null; return { r:+m[1], g:+m[2], b:+m[3], a: m[4] === undefined ? 1 : parseFloat(m[4]) }; };
  const hex = ({ r, g, b }) => '#' + [r, g, b].map(x => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, '0')).join('');
  const effBg = (el) => {
    const layers = []; let opaque = false;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return { value: null, indeterminate: true }; // image/gradient → genuinely unknown
      const c = parse(cs.backgroundColor);
      if (c && c.a > 0) { layers.push(c); if (c.a >= 1) { opaque = true; break; } }
    }
    // bottom of the stack: the opaque ancestor if any, else the UA canvas default (white) — deterministic, NOT a guess.
    // Only background-image/gradient yields indeterminate; a fully-unset chain renders white in every browser.
    let base = opaque ? layers.pop() : { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) { const t = layers[i], a = t.a; base = { r: t.r * a + base.r * (1 - a), g: t.g * a + base.g * (1 - a), b: t.b * a + base.b * (1 - a), a: 1 }; }
    return { value: hex(base), indeterminate: false };
  };
  const interactive = (el) => /^(a|button|input|select|textarea|summary)$/.test(el.tagName.toLowerCase()) || el.matches('[role=button],[role=link],[onclick],[tabindex]');
  const out = []; let i = 0; const idx = new Map();
  // ancestor landmarks — D-UX-* need "is this inside nav/header/tablist/form" without re-walking the DOM
  const AN = [['header','header,[role=banner]'],['nav','nav,[role=navigation]'],['main','main'],['footer','footer,[role=contentinfo]'],['form','form'],['aside','aside'],['tablist','[role=tablist],[role=radiogroup],[role=group],[role=menubar]'],['list','[role=list]']];
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    const col = parse(cs.color);
    let depth = 0; for (let p = el.parentElement; p; p = p.parentElement) depth++;
    const cls = (el.getAttribute('class') || '').trim().split(/\\s+/).filter(Boolean).sort().join('.');
    const tg = el.tagName.toLowerCase();
    idx.set(el, i);
    out.push({
      i: i++, tag: tg, role: el.getAttribute('role') || null, interactive: interactive(el),
      // --- UX-law fields: attributes/computed only — deterministic ---
      pi: el.parentElement && idx.has(el.parentElement) ? idx.get(el.parentElement) : null,
      an: AN.filter(([, q]) => el.parentElement && el.parentElement.closest(q)).map(([k]) => k),
      href: tg === 'a' ? (el.getAttribute('href') || '') : null,
      txt: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
      dt: (el.textContent || '').trim().length,
      ariaLabel: el.getAttribute('aria-label') || null, ariaPressed: el.getAttribute('aria-pressed'), ariaCurrent: el.getAttribute('aria-current'),
      cursor: cs.cursor, td: cs.textDecorationLine || cs.textDecoration, pos: cs.position,
      it: tg === 'input' ? (el.getAttribute('type') || 'text') : (tg === 'select' || tg === 'textarea' ? tg : null),
      id: el.id || null, forId: tg === 'label' ? (el.getAttribute('for') || null) : null, nm: el.getAttribute('name') || null,
      ph: el.getAttribute('placeholder') || null,
      oc: tg === 'select' ? el.options.length : null,
      ds: tg === 'select' ? [...el.options].some(o => o.hasAttribute('selected')) : (tg === 'input' && el.type === 'radio' ? el.checked : null),
      hasImg: !!el.querySelector('img,svg'),
      // accessible name from content: img alt / svg title / aria-labelled descendant (logo links are named by their alt)
      altName: !!el.querySelector('img[alt]:not([alt=""]),svg[aria-label],svg > title,[aria-label]'),
      fontPx: Math.round(parseFloat(cs.fontSize)) || null, fontWeight: cs.fontWeight,
      color: col && col.a > 0 ? hex(col) : null, bg: effBg(el),
      w: Math.round(r.width), h: Math.round(r.height), maxWidth: cs.maxWidth, depth,
      sig: el.tagName.toLowerCase() + '|' + cls,
      text: [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim().length > 0),
      tl: [...el.childNodes].reduce((t, n) => t + (n.nodeType === 3 ? n.textContent.trim().length : 0), 0),
      // content box (padding excluded): a 52px <td> with px-5 has 12px for text — the border box hides that
      cw: el.clientWidth ? Math.round(el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)) : null,
      chh: el.clientHeight ? Math.round(el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)) : null,
      scrollW: el.scrollWidth, clientW: el.clientWidth, overflowX: cs.overflowX,
      textOverflow: cs.textOverflow, whiteSpace: cs.whiteSpace,
      lineClamp: cs.getPropertyValue('-webkit-line-clamp') || cs.getPropertyValue('line-clamp') || 'none',
      x: Math.round(r.x), y: Math.round(r.y),
    });
  }
  return out;
})()`;

// Layout snapshot for capture detectors (D-ALIGN-01, D-STRESS-*). Taken twice by render probe — once
// with real data, once with inflated data — at a FIXED viewport each time.
//   rows    = the page's horizontal bands (children of <main>, descending through single-child
//             wrappers, plus top-level header/nav/footer). Edges come from BLOCK-LEVEL descendants
//             and media only: block boxes fill their container, so their extents ARE the container
//             line; inline text would make ragged right edges look like misalignment. Full-bleed
//             boxes (≥95% of viewport) are skipped so a coloured band doesn't hide its inner container.
//   regions = what must hold still under inflation: landmarks, rows, bordered/filled surfaces
//             (≥120×24), first-row table cells, [data-region]. Keyed by tag:nth-of-type path, so
//             duplicated list items get NEW keys and only the originals are compared.
export const LAYOUT_SNIPPET = `(() => {
  const vw = innerWidth, vh = innerHeight;
  const parse = (c) => { const m = c && c.match(/rgba?\\(([\\d.]+)[ ,]+([\\d.]+)[ ,]+([\\d.]+)(?:[ ,/]+([\\d.]+))?\\)/i); return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]].join(',') : null; };
  const shown = (el, cs) => cs.display !== 'none' && cs.visibility !== 'hidden' && el.getClientRects().length > 0;
  const keyOf = (el) => { const p = []; for (let n = el; n && n !== document.body && n.parentElement; n = n.parentElement) { let i = 0; for (let s = n.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === n.tagName) i++; p.push(n.tagName.toLowerCase() + ':' + i); } return p.reverse().join('>') || 'body'; };
  const BLOCK = /^(block|flex|grid|table|list-item|flow-root)$/;
  const isSurface = (el, cs) => {
    const bg = parse(cs.backgroundColor), pbg = el.parentElement ? parse(getComputedStyle(el.parentElement).backgroundColor) : null;
    const filled = bg && !bg.endsWith(',0') && bg !== pbg;
    const border = ['Top', 'Right', 'Bottom', 'Left'].some(s => parseFloat(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none');
    return filled || border || (cs.boxShadow && cs.boxShadow !== 'none');
  };
  const descend = (r) => { while (r && r.children.length === 1 && !/^(header|nav|footer|section|article)$/i.test(r.children[0].tagName)) r = r.children[0]; return r; };
  const main = document.querySelector('main');
  let rows = main ? [...descend(main).children] : [...descend(document.body).children];
  for (const lm of document.querySelectorAll('header,nav,footer')) if (!(main && main.contains(lm)) && !lm.parentElement.closest('header,nav,footer') && !rows.includes(lm)) rows.push(lm);
  const rowOut = [];
  for (const row of rows) {
    const cs = getComputedStyle(row); if (!shown(row, cs)) continue;
    const rr = row.getBoundingClientRect();
    let cl = Infinity, cr = -Infinity, n = 0, centered = 0, left = 0;
    for (const d of [row, ...row.querySelectorAll('*')]) {
      const ds = getComputedStyle(d); if (!shown(d, ds)) continue;
      if (/^(absolute|fixed)$/.test(ds.position) || !BLOCK.test(ds.display)) continue;
      const r = d.getBoundingClientRect(); if (r.width < 1 || r.height < 1 || r.width >= 0.95 * vw) continue;
      // A visible surface (border/fill/shadow, ≥120px) IS an alignment line by its border edge, even as
      // a flex/grid item (stat-card grids, 2-col card layouts — skipping them read the
      // cards' padded text as a 20px misalignment). A plain flex/grid item doesn't fill its container,
      // so its extent is content, not the container line → skipped. A plain normal-flow block fills
      // its container; its padding is invisible (Tailwind border-box: max-w-6xl px-6 vs px-8 share a
      // border box but put text 8px apart) → content box.
      const surf = r.width >= 120 && isSurface(d, ds);
      if (!surf && d !== row && /(flex|grid)$/.test(getComputedStyle(d.parentElement).display)) continue;
      const inset = surf ? [0, 0] : [parseFloat(ds.paddingLeft) + parseFloat(ds.borderLeftWidth), parseFloat(ds.paddingRight) + parseFloat(ds.borderRightWidth)];
      cl = Math.min(cl, r.left + inset[0]); cr = Math.max(cr, r.right - inset[1]); n++;
      if (d.childNodes.length && [...d.childNodes].some(t => t.nodeType === 3 && t.textContent.trim())) { if (ds.textAlign === 'center') centered++; else left++; }
    }
    rowOut.push({ key: keyOf(row), tag: row.tagName.toLowerCase(), n, h: Math.round(rr.height), y: Math.round(rr.top + scrollY),
      cl: n ? Math.round(cl) : null, cr: n ? Math.round(cr) : null,
      centered: centered > 0 && centered >= 2 * left, fixed: /^(fixed)$/.test(cs.position) });
  }
  const regions = [], seen = new Set();
  const add = (el, kind) => {
    if (seen.has(el) || regions.length >= 600) return; const cs = getComputedStyle(el); if (!shown(el, cs)) return;
    const r = el.getBoundingClientRect(); seen.add(el);
    let inScrollX = false; for (let p = el.parentElement; p; p = p.parentElement) if (/^(auto|scroll)$/.test(getComputedStyle(p).overflowX)) { inScrollX = true; break; }
    // card = fill/shadow or any side border; divider = top/bottom border only (list row separator).
    // D-STRESS-02 holds cards/cells fixed but not divider rows (by design, option b).
    const sides = ['Top', 'Right', 'Bottom', 'Left'].filter(sd => parseFloat(cs['border' + sd + 'Width']) > 0 && cs['border' + sd + 'Style'] !== 'none');
    const bgc = parse(cs.backgroundColor), pbgc = el.parentElement ? parse(getComputedStyle(el.parentElement).backgroundColor) : null;
    const filled = bgc && !bgc.endsWith(',0') && bgc !== pbgc, shadow = cs.boxShadow && cs.boxShadow !== 'none';
    const sk = kind !== 'surface' ? null : (filled || shadow || sides.includes('Left') || sides.includes('Right')) ? 'card' : 'divider';
    regions.push({ key: keyOf(el), tag: el.tagName.toLowerCase(), kind, sk, x: Math.round(r.left), y: Math.round(r.top + scrollY), w: Math.round(r.width), h: Math.round(r.height),
      sh: el.scrollHeight, ch: el.clientHeight, ovX: cs.overflowX, ovY: cs.overflowY, nd: el.getElementsByTagName('*').length, kids: el.children.length, inScrollX });
  };
  rows.forEach(r => add(r, 'row'));
  document.querySelectorAll('header,nav,main,aside,footer,section,article,[role=region],[role=navigation],[role=complementary],[role=banner],[role=contentinfo],[data-region]').forEach(e => add(e, 'landmark'));
  document.querySelectorAll('table tr:first-child > td, table tr:first-child > th').forEach(e => add(e, 'cell'));
  for (const el of document.querySelectorAll('body *')) {
    if (regions.length >= 600) break;
    const cs = getComputedStyle(el); if (!shown(el, cs) || !BLOCK.test(cs.display)) continue;
    const r = el.getBoundingClientRect(); if (r.width >= 120 && r.height >= 24 && isSurface(el, cs)) add(el, 'surface');
  }
  // list containers: their child count is what inflation multiplies (D-STRESS-03 evidence)
  document.querySelectorAll('ul,ol,tbody,[role=list],[role=grid],[role=feed]').forEach(e => add(e, 'list'));
  const PAGER = '[aria-label*="pagination" i],[aria-label*="페이지" i],[class*="pagination" i],[class*="pager" i],[data-pagination]';
  const pager = !!document.querySelector(PAGER) || [...document.querySelectorAll('button,a')].some(b => /^(더\\s*보기|load more|show more|see more|next|다음)/i.test((b.textContent || '').trim()));
  // inner gaps (D-UX-02 Proximity): per container with ≥3 stacked block children inside <main>, the
  // median vertical gap between consecutive children. Section gaps come from rows[].y/h.
  const gaps = [];
  for (const el of (main || document.body).querySelectorAll('*')) {
    if (gaps.length >= 200) break;
    const kids = [...el.children].filter(k => { const ks = getComputedStyle(k); return shown(k, ks) && BLOCK.test(ks.display) && !/^(absolute|fixed)$/.test(ks.position); });
    if (kids.length < 3) continue;
    const rs = kids.map(k => k.getBoundingClientRect()).sort((a, b) => a.top - b.top);
    const g = []; for (let j = 1; j < rs.length; j++) { const d = rs[j].top - rs[j - 1].bottom; if (d >= -1 && rs[j].left < rs[j - 1].right && rs[j].right > rs[j - 1].left) g.push(Math.max(0, Math.round(d))); }
    if (g.length < 2) continue; g.sort((a, b) => a - b);
    gaps.push({ key: keyOf(el), n: kids.length, gap: g[Math.floor(g.length / 2)] });
  }
  const de = document.documentElement;
  return { meta: { vw, vh, docH: de.scrollHeight, docW: de.scrollWidth, pager }, rows: rowOut, regions, gaps };
})()`;

// Async-state snapshot (D-STATE-01/02). render probe takes it three times: settled, with data requests
// held open (pending), and with data requests forced to HTTP 500 (error). Only `main` text counts so
// a static header/footer can't mask a blank content area. The Next.js dev overlay lives in a shadow
// root (<nextjs-portal>), invisible to innerText — checked by tag.
export const STATE_SNIPPET = `(() => {
  const vis = (e) => { const cs = getComputedStyle(e); return cs.display !== 'none' && cs.visibility !== 'hidden' && e.getClientRects().length > 0; };
  const scope = document.querySelector('main') || document.body;
  const text = (scope.innerText || '').trim();
  const BUSY = '[aria-busy="true"],[role=progressbar],[role=status],progress,[class*="skeleton" i],[class*="shimmer" i],[class*="spinner" i],[class*="loading" i],[class*="loader" i],[class*="animate-pulse"],[class*="animate-spin"],[data-loading]';
  const busyEls = [...document.querySelectorAll(BUSY)].filter(vis);
  const ERR_TXT = /(오류|에러|실패|문제가 발생|다시 시도|불러오지 못|불러올 수 없|error|failed|went wrong|try again|retry)/i;
  const errEls = [...document.querySelectorAll('[role=alert],[aria-live="assertive"],[class*="error" i]')].filter(vis);
  const bodyTxt = document.body.innerText || '';
  const STACK = /(Unhandled Runtime Error|Application error|TypeError:|ReferenceError:|\\bat \\S+ \\(\\S+:\\d+:\\d+\\)|Traceback \\(most recent)/;
  // Next.js dev mounts <nextjs-portal> on EVERY page (dev indicator) — its presence means nothing
  // (Next.js dev server: settled pages all had it). Its VISIBLE shadow text is empty when
  // healthy and reads "Runtime TypeError … 1 Issue" when an error surfaces → read the text, not the tag.
  const portal = document.querySelector('nextjs-portal');
  const portalTxt = portal && portal.shadowRoot ? [...portal.shadowRoot.children].filter(e => !/^(STYLE|SCRIPT|LINK)$/.test(e.tagName)).map(e => e.innerText || '').join(' ') : '';
  const overlay = /Runtime \\w*Error|Unhandled|Build Error|Console Error|\\b[1-9]\\d* Issues?\\b/.test(portalTxt);
  const sm = bodyTxt.match(STACK);
  return { textLen: text.length, busy: busyEls.length > 0, busyEvidence: busyEls.slice(0, 3).map(e => e.tagName.toLowerCase() + '.' + (e.className && e.className.toString ? e.className.toString().slice(0, 40) : '')),
    errorUi: errEls.length > 0 || ERR_TXT.test(text), stack: overlay || !!sm, stackEvidence: overlay ? 'nextjs dev overlay' : (sm ? sm[0] : '') };
})()`;

// ---------- UX-law detectors (capture-only — never on the --observed path) ----------
// Each finding carries law · screen · fix so the report reads "screen · law — what → how", not an id.
// All thresholds are DESIGN values (severity: see uxSev); --gate-ux
// escalates only the ones that have no legitimate dense-dashboard/marketing exception.
const VH = c => c.base && c.base.meta ? c.base.meta.vh : 800;
const isDesk = c => c.vw >= 1024, isMobile = c => c.vw < 600;
const satBg = o => !!(o.bg && !o.bg.indeterminate && o.bg.value && rgbOf(o.bg.value) && isSaturated(rgbOf(o.bg.value)));
const satFg = o => !!(o.color && rgbOf(o.color) && isSaturated(rgbOf(o.color)));
const lab = o => ((o.ariaLabel || o.txt || "") + "").trim().toLowerCase();
const inAny = (o, ...ks) => (o.an || []).some(k => ks.includes(k));
const kidsOf = (obs) => { const m = new Map(); for (const o of obs) if (o.pi != null) { if (!m.has(o.pi)) m.set(o.pi, []); m.get(o.pi).push(o); } return m; };
const F = (id, law, c, sev, msg, fix, evidence) => ({ id, law, screen: `${c.route || "?"}@${c.vw}`, severity: sev, msg, fix, evidence: evidence || "" });
const uxSev = (ctx, id) => ctx.gateUx && /^D-UX-(01|03|04|13|14|15|16|17)$/.test(id) ? "error" : "warn";
// UX-BRIEF 7-1 declaration for this route (null = no declaration, "none" = 없음(열람), or {label, selector, mobile})
function declaredPrimary(ctx, route) {
  const t = ctx.uxBrief && ctx.uxBrief.rows; if (!t || !route) return null;
  const norm = r => (r || "/").replace(/\/+$/, "") || "/";
  const rt = norm(route);
  for (const row of t) {
    const pat = "^" + norm(row.route).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\[[^\]]+\\\]/g, "[^/]+") + "$"; // [param] → one segment
    if (new RegExp(pat).test(rt)) return /^없음/.test(row.label) ? "none" : row;
  }
  return null;
}
const UX_DETECTORS = [
  // Von Restorff — one emphasized action LABEL per first screen (same label repeated = 1)
  function primaryActionCount(c, ctx) {
    const obs = c.observed || []; if (!obs.length) return [];
    const decl = declaredPrimary(ctx, c.route); if (decl === "none") return [];
    const vh = VH(c);
    const emph = o => o.interactive && satBg(o) && (o.dt > 0 || o.ariaLabel) && o.w >= 32 && o.h >= 24 &&
      !inAny(o, "nav", "header", "tablist", "footer") && !o.ariaCurrent && !/(^|\.)active(\.|$)/.test(o.sig || "");
    const cands = obs.filter(o => emph(o) && o.y < vh);          // first screen: how many compete
    const labelsAll = [...new Set(obs.filter(emph).map(lab).filter(Boolean))]; // whole page: is the declared one emphasized at all
    const labels = [...new Set(cands.map(lab).filter(Boolean))];
    const sev = uxSev(ctx, "D-UX-01"), out = [];
    if (labels.length >= ctx.thresholds.uxCtaMin)
      out.push(F("D-UX-01", "Von Restorff", c, sev, `first screen emphasizes ${labels.length} different actions (one should stand out)`,
        decl ? `keep "${decl.label}" as the only primary; make ${labels.filter(l => l !== decl.label.toLowerCase()).map(l => `"${l}"`).join(", ")} secondary/ghost` : `pick one primary label; demote the rest to secondary/ghost`,
        labels.slice(0, 5).join(" | ")));
    // emphasized but below the fold is Fitts' question (D-UX-04 on mobile), not Von Restorff's
    if (decl && !labelsAll.includes(decl.label.toLowerCase())) {
      const want = decl.label.toLowerCase(), present = obs.some(o => o.interactive && lab(o) === want);
      if (!present) out.push(F("D-UX-01", "Von Restorff", c, sev, `declared primary action "${decl.label}" (UX-BRIEF 7-1) is not rendered with that label`, `render it with that exact label/aria-label, or fix the 7-1 row`, labels.join(" | ")));
      else out.push(F("D-UX-01", "Von Restorff", c, sev, `declared primary action "${decl.label}" (UX-BRIEF 7-1) is not the emphasized one`, `apply the primary variant to "${decl.label}"${labels.length ? `; emphasized now: ${labels.join(", ")}` : " — nothing on the first screen is emphasized"}`, labels.join(" | ")));
    }
    return out;
  },
  // Proximity — section gap vs item gap ratio (rows-based so <section>-less pages still measure)
  function proximityRatio(c, ctx) {
    if (!isDesk(c) || !c.base) return [];
    const rows = (c.base.rows || []).filter(r => r.y != null && r.h > 0 && !r.fixed).sort((a, b) => a.y - b.y);
    const sec = []; for (let i = 1; i < rows.length; i++) { const d = rows[i].y - (rows[i - 1].y + rows[i - 1].h); if (d >= 0) sec.push(d); }
    const inner = (c.base.gaps || []).map(g => g.gap).filter(g => g > 0).sort((a, b) => a - b);
    if (rows.length < 3 || sec.length < 2 || inner.length < 1) return []; // no-claim (reported via captures[].proximity)
    const secMin = Math.min(...sec.filter(d => d > 0).concat([Infinity])), item = inner[Math.floor(inner.length / 2)];
    if (!isFinite(secMin) || item === 0) return [];
    const ratio = secMin / item;
    return ratio < ctx.thresholds.uxGapRatio
      ? [F("D-UX-02", "Proximity", c, "warn", `section gap / item gap = ${ratio.toFixed(2)} (< ${ctx.thresholds.uxGapRatio}) — groups don't read as groups`, `widen the gap BETWEEN sections (use the section spacing token) or tighten gaps WITHIN groups`, `min section gap ${secMin} · median item gap ${item}`)] : [];
  },
  // Hick — primary nav item count (category/filter/tag navs and footers excluded; a tablist/group = 1 control)
  function navChoiceCount(c, ctx) {
    const obs = c.observed || []; if (!obs.length) return [];
    const K = kidsOf(obs), vh = VH(c);
    const navs = obs.filter(o => (o.tag === "nav" || o.role === "navigation") && !inAny(o, "footer", "nav") && !(o.ariaLabel && /카테고리|필터|태그|category|filter|tag|pagination|페이지|breadcrumb/i.test(o.ariaLabel)) && o.role !== "list");
    const out = [], sev = uxSev(ctx, "D-UX-03");
    for (const nav of navs) {
      const bottom = isMobile(c) && /^(fixed|sticky)$/.test(nav.pos) && nav.y > vh / 2;
      if (isMobile(c) && !bottom) continue; // mobile: only a bottom bar is judged (collapsed menus are unobservable)
      let n = 0; const seenGroup = new Set(), labels = [];
      const walk = (p, inInteractive) => { for (const k of K.get(p) || []) {
        if (/tablist|radiogroup|group|menubar/.test(k.role || "")) { seenGroup.add(k.i); n++; continue; }
        if (k.interactive && !inInteractive && !inAny(k, "tablist")) { n++; labels.push(lab(k)); walk(k.i, true); continue; }
        walk(k.i, inInteractive); } };
      walk(nav.i, false);
      const max = bottom ? ctx.thresholds.uxBottomNavMax : ctx.thresholds.uxNavMax;
      if (n > max) out.push(F("D-UX-03", "Hick", c, sev, `${bottom ? "bottom" : "primary"} nav offers ${n} choices (> ${max})`, `group into ≤${max} top-level items; move the rest under a section or overflow menu`, labels.slice(0, 8).join(" | ")));
    }
    return out;
  },
  // Fitts — declared primary action reachable on the mobile first screen
  function primaryAboveFoldMobile(c, ctx) {
    if (!isMobile(c)) return [];
    const decl = declaredPrimary(ctx, c.route); if (!decl || decl === "none") return [];
    const obs = c.observed || [], vh = VH(c), want = decl.label.toLowerCase();
    const hits = obs.filter(o => o.interactive && lab(o) === want);
    const sev = uxSev(ctx, "D-UX-04");
    if (!hits.length) return [F("D-UX-04", "Fitts", c, sev, `declared primary action "${decl.label}" not found on the mobile page`, `render the primary action with that exact label (or update UX-BRIEF 7-1)`, "")];
    const top = Math.min(...hits.map(o => o.y));
    return top > vh ? [F("D-UX-04", "Fitts", c, sev, `primary action "${decl.label}" is below the mobile first screen (y=${top}, viewport ${vh})`, `move it into the first screen or add a sticky bottom action bar`, `y ${top} > vh ${vh}`)] : [];
  },
  // Von Restorff — everything emphasized = nothing emphasized
  function emphasisOverload(c, ctx) {
    if (!isDesk(c)) return []; const obs = c.observed || []; const K = kidsOf(obs); let worst = null;
    // ≥6 siblings: a 5-item stat line with 2 coloured numbers is data emphasis, not overload
    for (const [pi, ks] of K) { const t = ks.filter(k => k.dt > 0 && k.text); if (t.length < 6) continue;
      const em = t.filter(k => [(parseInt(k.fontWeight, 10) >= 700), satFg(k), satBg(k)].filter(Boolean).length >= 2).length;
      const pct = em / t.length; if (pct > ctx.thresholds.uxEmphasisPct && (!worst || pct > worst.pct)) worst = { pct, n: t.length, em, key: obs[pi] ? obs[pi].sig : pi }; }
    return worst ? [F("D-UX-05", "Von Restorff", c, "warn", `${Math.round(worst.pct * 100)}% of ${worst.n} sibling texts carry 2+ emphasis cues (bold + saturated color/background)`, `keep emphasis for the one element that matters; drop bold/colour from the rest`, `${worst.key}: ${worst.em}/${worst.n}`)] : [];
  },
  // Hick — a flat run of equal-rank buttons
  function sameRankButtonRun(c, ctx) {
    if (!isDesk(c)) return []; const obs = c.observed || []; const K = kidsOf(obs); const hits = [];
    for (const [, ks] of K) { const b = ks.filter(k => k.interactive && !inAny(k, "nav", "tablist", "header", "footer") && (k.tag === "button" || k.role === "button" || (k.tag === "a" && satBg(k))));
      const by = {}; for (const k of b) { const key = k.sig + "|" + k.fontPx + "|" + (k.bg && k.bg.value); (by[key] = by[key] || []).push(k); }
      for (const run of Object.values(by)) if (run.length >= ctx.thresholds.uxRunMax) hits.push(run); }
    return hits.length ? [F("D-UX-06", "Hick", c, "warn", `${hits[0].length} equal-rank buttons in a row (≥ ${ctx.thresholds.uxRunMax})`, `rank them (one primary, others secondary) or fold the tail into a menu`, hits[0].slice(0, 6).map(lab).join(" | "))] : [];
  },
  // Hick — option count / missing defaults
  function optionOverload(c, ctx) {
    if (!isDesk(c)) return []; const obs = c.observed || []; const out = [];
    const sel = obs.filter(o => o.tag === "select" && o.oc != null);
    const big = sel.filter(o => o.oc >= ctx.thresholds.uxOptMax);
    if (big.length) out.push(F("D-UX-07", "Hick", c, "warn", `<select> with ${big[0].oc} options (≥ ${ctx.thresholds.uxOptMax})`, `use a searchable combobox or group options`, big.slice(0, 3).map(o => `${o.nm || o.id || "select"}:${o.oc}`).join(" | ")));
    const radios = {}; for (const o of obs.filter(o => o.it === "radio" && o.nm)) (radios[o.nm] = radios[o.nm] || []).push(o);
    const bigR = Object.entries(radios).filter(([, r]) => r.length >= ctx.thresholds.uxRadioMax);
    if (bigR.length) out.push(F("D-UX-07", "Hick", c, "warn", `radio group "${bigR[0][0]}" has ${bigR[0][1].length} options (≥ ${ctx.thresholds.uxRadioMax})`, `use a select/combobox or split into steps`, ""));
    const noDef = sel.filter(o => o.ds === false).map(o => o.nm || o.id || "select").concat(Object.entries(radios).filter(([, r]) => !r.some(x => x.ds)).map(([n]) => n));
    if (noDef.length) out.push(F("D-UX-07", "Hick", c, "warn", `${noDef.length} choice control(s) without a default selection`, `preselect the most common option (the cheapest Hick mitigation)`, noDef.slice(0, 4).join(" | ")));
    return out;
  },
  // Hick — long single-step form
  function formWithoutSteps(c, ctx) {
    if (!isDesk(c)) return []; const obs = c.observed || []; const K = kidsOf(obs); const out = [];
    for (const f of obs.filter(o => o.tag === "form")) { let n = 0, step = false;
      const walk = p => { for (const k of K.get(p) || []) { if (k.it && !/^(hidden|submit|button|reset)$/.test(k.it)) n++; if (k.ariaCurrent === "step" || k.tag === "progress" || k.role === "progressbar") step = true; walk(k.i); } };
      walk(f.i);
      if (n >= ctx.thresholds.uxFormFields && !step) out.push(F("D-UX-08", "Hick", c, "warn", `form has ${n} fields with no step indicator`, `split into steps with progress, or group with fieldset/legend`, `${f.id || f.nm || "form"}: ${n} fields`)); }
    return out;
  },
  // Fitts — crowded targets on mobile, clipped text-link hit areas
  function touchSpacing(c, ctx) {
    if (!isMobile(c)) return []; const obs = c.observed || []; const K = kidsOf(obs); const close = [];
    for (const [, ks] of K) { const t = ks.filter(k => k.interactive && k.w > 0 && k.h > 0);
      for (let a = 0; a < t.length; a++) for (let b = a + 1; b < t.length; b++) { const A = t[a], B = t[b];
        const dx = Math.max(0, Math.max(A.x, B.x) - Math.min(A.x + A.w, B.x + B.w)), dy = Math.max(0, Math.max(A.y, B.y) - Math.min(A.y + A.h, B.y + B.h));
        const overlap = dx === 0 && dy === 0; if (!overlap && Math.max(dx, dy) < ctx.thresholds.uxTouchGap && (dx === 0 || dy === 0)) close.push(`${lab(A) || A.tag}↔${lab(B) || B.tag} ${Math.max(dx, dy)}px`); } }
    // (a "thin inline link" rule was tried and dropped: an inline <a>'s box is the font box
    // (17px at 16px), never the line box, so it fired on every nav link; WCAG 2.5.8 exempts inline text links.)
    return close.length ? [F("D-UX-10", "Fitts", c, "warn", `${close.length} adjacent target pair(s) closer than ${ctx.thresholds.uxTouchGap}px`, `add gap between tappable items`, close.slice(0, 4).join(" | "))] : [];
  },
  // Proximity — label closer to a different input than its own
  function labelProximity(c, ctx) {
    if (!isDesk(c)) return []; const obs = c.observed || []; const inputs = obs.filter(o => o.it && o.id); const hits = [];
    const dist = (a, b) => Math.hypot(Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w)), Math.max(0, Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h)));
    for (const l of obs.filter(o => o.tag === "label" && o.forId)) { const own = inputs.find(i => i.id === l.forId); if (!own) continue;
      const d0 = dist(l, own), other = Math.min(...inputs.filter(i => i !== own).map(i => dist(l, i)).concat([Infinity]));
      if (other < d0) hits.push(`"${lab(l)}" → ${l.forId} ${Math.round(d0)}px, nearer input ${Math.round(other)}px`); }
    return hits.length ? [F("D-UX-11", "Proximity", c, "warn", `${hits.length} label(s) sit closer to another field than to their own`, `place each label directly above/beside its input; tighten label-input gap`, hits.slice(0, 3).join(" | "))] : [];
  },
  // Proximity — heading bound to the wrong block
  function headingBinding(c, ctx) {
    if (!isDesk(c)) return []; const obs = c.observed || []; const K = kidsOf(obs); const hits = [];
    for (const [, ks] of K) { const seq = ks.filter(k => k.h > 0).sort((a, b) => a.y - b.y);
      for (let j = 1; j < seq.length - 1; j++) { const h = seq[j]; if (!/^h[2-3]$/.test(h.tag)) continue;
        const above = h.y - (seq[j - 1].y + seq[j - 1].h), below = seq[j + 1].y - (h.y + h.h);
        if (above >= 0 && below > above * 1.2 && below - above > 4) hits.push(`"${lab(h)}" above ${above} / below ${below}`); } }
    return hits.length ? [F("D-UX-12", "Proximity", c, "warn", `${hits.length} heading(s) sit closer to the previous block than to their own content`, `heading margin-top > margin-bottom`, hits.slice(0, 3).join(" | "))] : [];
  },
  // Jakob — home/logo link top-left
  function logoPosition(c, ctx) {
    if (!isDesk(c)) return []; const obs = c.observed || [];
    const home = obs.filter(o => o.tag === "a" && inAny(o, "header") && (o.href === "/" || o.href === "" || o.hasImg)).sort((a, b) => a.y - b.y || a.x - b.x)[0];
    if (!home) return [];
    return home.x > ctx.thresholds.uxLogoX * c.vw ? [F("D-UX-13", "Jakob", c, uxSev(ctx, "D-UX-13"), `home/logo link sits at x=${home.x} (right of the left quarter)`, `put the logo/home link top-left where users expect it`, `x ${home.x} / vw ${c.vw}`)] : [];
  },
  // Jakob — body links indistinguishable from text
  function linkAffordance(c, ctx) {
    if (!isDesk(c)) return []; const obs = c.observed || [];
    const hits = obs.filter(o => o.tag === "a" && o.text && inAny(o, "main") && !inAny(o, "nav", "tablist") && o.pi != null && obs[o.pi] && /^(p|li|td|dd|span|div)$/.test(obs[o.pi].tag) && obs[o.pi].text &&
      !/underline/.test(o.td || "") && o.color && obs[o.pi].color && o.color === obs[o.pi].color && !satBg(o));
    return hits.length ? [F("D-UX-14", "Jakob", c, uxSev(ctx, "D-UX-14"), `${hits.length} body link(s) look exactly like surrounding text (same colour, no underline)`, `use the link colour token or underline inline links`, hits.slice(0, 4).map(lab).join(" | "))] : [];
  },
  // Jakob — label below input / placeholder-only
  function labelConvention(c, ctx) {
    if (!isDesk(c)) return []; const obs = c.observed || []; const out = [], sev = uxSev(ctx, "D-UX-15");
    const inputs = obs.filter(o => o.it && !/^(hidden|submit|button|reset|checkbox|radio)$/.test(o.it));
    const labelled = new Set(obs.filter(o => o.tag === "label" && o.forId).map(o => o.forId));
    const phOnly = inputs.filter(i => i.ph && !i.ariaLabel && !(i.id && labelled.has(i.id)) && !(i.pi != null && obs[i.pi] && obs[i.pi].tag === "label"));
    if (phOnly.length) out.push(F("D-UX-15", "Jakob", c, sev, `${phOnly.length} input(s) rely on placeholder only (no visible label)`, `add a visible <label>; placeholder disappears on focus`, phOnly.slice(0, 4).map(i => i.ph).join(" | ")));
    const below = [];
    for (const l of obs.filter(o => o.tag === "label" && o.forId)) { const own = inputs.find(i => i.id === l.forId); if (own && l.y >= own.y + own.h) below.push(lab(l)); }
    if (below.length) out.push(F("D-UX-15", "Jakob", c, sev, `${below.length} label(s) rendered below their input`, `labels go above (or left of) the field`, below.slice(0, 4).join(" | ")));
    return out;
  },
  // Jakob — primary nav off the first screen and not persistent
  function navPersistence(c, ctx) {
    const obs = c.observed || []; const vh = VH(c);
    const nav = obs.filter(o => (o.tag === "nav" || o.role === "navigation") && !inAny(o, "footer", "nav") && !(o.ariaLabel && /카테고리|필터|태그|category|filter|tag|pagination|breadcrumb/i.test(o.ariaLabel))).sort((a, b) => a.y - b.y)[0];
    if (!nav) return [];
    return (nav.y > vh && !/^(fixed|sticky)$/.test(nav.pos)) ? [F("D-UX-16", "Jakob", c, uxSev(ctx, "D-UX-16"), `primary nav starts at y=${nav.y}, outside the first screen, and is not sticky`, `keep navigation visible (top sticky / bottom bar on mobile)`, `y ${nav.y} > vh ${vh}`)] : [];
  },
  // Jakob — looks like a button but is a dead link / looks like a link but is a button
  function controlShape(c, ctx) {
    if (!isDesk(c)) return []; const obs = c.observed || []; const out = [], sev = uxSev(ctx, "D-UX-17");
    const dead = obs.filter(o => o.tag === "a" && satBg(o) && /^(#|javascript:)/.test(o.href || "") );
    if (dead.length) out.push(F("D-UX-17", "Jakob", c, sev, `${dead.length} button-styled <a> with href "#"/javascript:`, `use <button> for actions; <a> only navigates`, dead.slice(0, 4).map(lab).join(" | ")));
    const ul = obs.filter(o => o.tag === "button" && /underline/.test(o.td || ""));
    if (ul.length) out.push(F("D-UX-17", "Jakob", c, sev, `${ul.length} <button> styled with underline (reads as a link)`, `buttons: filled/outlined; links: underlined`, ul.slice(0, 4).map(lab).join(" | ")));
    return out;
  },
  // a11y guard against the Von Restorff gaming path: demoting secondary actions to icon-only
  function namelessInteractive(c) {
    if (!isDesk(c)) return []; const obs = c.observed || [];
    const hits = obs.filter(o => o.interactive && !/^(input|select|textarea)$/.test(o.tag) && o.dt === 0 && !o.ariaLabel && !o.altName && o.w > 0 && o.h > 0 && !inAny(o, "tablist"));
    return hits.length ? [F("D-A11Y-04", "Von Restorff", c, "warn", `${hits.length} interactive element(s) with no accessible name (icon-only)`, `add aria-label or visible text — demoting to icon-only is not how you make one action primary`, hits.slice(0, 4).map(o => `${o.tag}.${(o.sig || "").split("|")[1] || ""}`.slice(0, 40)).join(" | "))] : [];
  },
];

// UX-BRIEF §7-1 table: `| route | screen | label | selector | mobile |` under a "### 7-1" heading.
function loadUxBrief(path) {
  const md = path ? readOr(path) : null; if (md == null) return path ? { unreadable: path, rows: [] } : null;
  const ver = (md.match(/<!--\s*ux-principles\s+(v\d+)\s*-->/) || [])[1] || null;
  const sec = md.split(/\n(?=###?\s)/).find(b => /^###\s*7-1/.test(b)) || "";
  const rows = [];
  for (const line of sec.split("\n")) { const m = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*$/); if (!m || /^-+$/.test(m[1]) || /^라우트$/.test(m[1])) continue;
    rows.push({ route: m[1], screen: m[2], label: m[3].replace(/`/g, ""), selector: m[4].replace(/`/g, ""), mobile: m[5] }); }
  return { path, version: ver, rows };
}

function loadCapture(path) {
  try { const c = JSON.parse(readFileSync(path, "utf8")); return c && (c.base || c.states) ? c : null; } catch { return null; }
}

// ---------- main ----------
function run(argv) {
  const files = [], opt = { tokens: null, tokenSource: [], observed: null, capture: [], uxBrief: null, dispositions: null, md: false, gate: false, strict: false, gateRuntime: false, gateLayout: false, gateUx: false, thresholds: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tokens") opt.tokens = argv[++i];
    // repeatable: the actual token source(s) — CSS custom-property declarations are the Ground
    // Truth the docs merely describe. Takes precedence over --tokens for allow-set harvesting.
    else if (a === "--token-source") opt.tokenSource.push(argv[++i]);
    else if (a === "--observed") opt.observed = argv[++i];
    // repeatable: render probe capture (route × viewport) — carries its own observed[] + layout/state snapshots
    else if (a === "--capture") opt.capture.push(argv[++i]);
    else if (a === "--gate-layout") opt.gateLayout = true; // opt-in: D-ALIGN-01 · D-STRESS-01~03 warn → error
    else if (a === "--ux-brief") opt.uxBrief = argv[++i];   // docs/design/UX-BRIEF.md — §7-1 declared primary actions (D-UX-01/04 compare against it)
    else if (a === "--gate-ux") opt.gateUx = true;          // D-UX-01/03/04/13~17 warn → error (02/05~12 stay warn: dense dashboards are legitimate — but see --dispositions)
    else if (a === "--dispositions") opt.dispositions = argv[++i]; // JSON {"<id>|<screen>": {status:"fixed"|"waived", reason}} — under --gate, a gate-class warn with NO disposition is an error
    else if (a === "--md") opt.md = true;
    else if (a === "--gate") opt.gate = true;
    else if (a === "--strict") opt.strict = true; // opt-in: enables D-LAYOUT-11 (sibling overlap, low-confidence)
    else if (a === "--gate-runtime") opt.gateRuntime = true; // opt-in: escalates document-level D-LAYOUT-08 to error
    else if (a === "--observe-snippet") { process.stdout.write(OBSERVE_SNIPPET + "\n"); process.exit(0); }
    else if (a === "--layout-snippet") { process.stdout.write(LAYOUT_SNIPPET + "\n"); process.exit(0); }
    else if (a === "--state-snippet") { process.stdout.write(STATE_SNIPPET + "\n"); process.exit(0); }
    else if (a === "--max-colors") opt.thresholds.maxDistinctColors = +argv[++i];
    else if (!a.startsWith("--")) files.push(a);
  }
  const thresholds = {
    maxDistinctColors: 8, maxFontFamilies: 2, spacingBase: 4, maxOffGrid: 0,
    maxRadii: 3, maxShadows: 4, maxImportant: 2, maxFontWeights: 4,
    minBodyFontPx: 12, maxMotionMs: 300, maxFontSizes: 6,
    maxDistinctSpacing: 8, maxBorderWidths: 3,
    minTargetPx: 44, maxTextWidth: 760, minFixedWidthPx: 600, maxRepeatedBlocks: 6,
    minHeadingRatio: 1.5, alignTol: 1, alignNear: 24, driftTol: 1, growTol: 2, scrollK: 3,
    // UX-law design values (these are ratios/counts)
    uxCtaMin: 2, uxGapRatio: 1.5, uxNavMax: 7, uxBottomNavMax: 5, uxEmphasisPct: 0.3, uxRunMax: 5, uxOptMax: 15, uxRadioMax: 7, uxFormFields: 10, uxTouchGap: 8, uxLogoX: 0.25, ...opt.thresholds,
  };
  const observed = loadObserved(opt.observed);
  const tokenSets = buildTokenSets(opt.tokens, opt.tokenSource);
  const uxBrief = loadUxBrief(opt.uxBrief);
  const ctx = { tokenColors: tokenSets.colors, tokenPx: tokenSets.px, tokenSets, observed, thresholds, strict: opt.strict, gateRuntime: opt.gateRuntime, gateLayout: opt.gateLayout, gateUx: opt.gateUx, uxBrief };

  const perFile = files.map(f => {
    const { css, rootVars, decls } = harvest(readFileSync(f, "utf8"));
    const findings = DETECTORS.flatMap(d => { try { return d({ css, rootVars, decls }, ctx); } catch { return []; } });
    return { file: f, findings };
  });
  // Captures are their own subjects (a live route at one viewport): each runs the observed-based
  // detectors on ITS observed[] plus the capture detectors, exactly once — never multiplied by files.
  const EMPTY = { css: "", rootVars: {}, decls: [] };
  const captures = opt.capture.map(p => ({ p, c: loadCapture(p) }));
  for (const { p, c } of captures) {
    if (!c) { perFile.push({ file: p, findings: [{ id: "D-CAPTURE", severity: "warn", msg: "unreadable capture — skipped (no claim)", evidence: p }] }); continue; }
    const cctx = { ...ctx, observed: Array.isArray(c.observed) ? c.observed : [] };
    const obsFindings = cctx.observed.length ? DETECTORS.flatMap(d => { try { return d(EMPTY, cctx); } catch { return []; } }) : [];
    const capFindings = CAPTURE_DETECTORS.concat(UX_DETECTORS).flatMap(d => { try { return d(c, cctx); } catch { return []; } });
    perFile.push({ file: `${c.route || p}@${c.vw || "?"}`, findings: obsFindings.concat(capFindings) });
  }

  let all = perFile.flatMap(p => p.findings.map(x => ({ ...x, file: p.file })));
  // Dispositions : a warn nobody answered is not a gate. Under --gate, every GATE-CLASS warn
  // (layout·state·ux·crushed-column — the ones that encode a user policy) must carry a disposition:
  //   fixed  → the finding should be gone; if it is still here it is an error ("claimed fixed, still fires")
  //   waived → kept as warn, reason recorded (≥10 chars) — the exception lives in a file, not in the model's head
  //   none   → error "undispositioned". Static/cliché warns (D-TYPE/D-AIDEFAULT/…) are exempt — they were never policy.
  const GATE_CLASS = /^(D-UX-\d\d|D-A11Y-04|D-ALIGN-01|D-STRESS-0[123]|D-STATE-0[12]|D-LAYOUT-12)$/;
  const disp = (() => { if (!opt.dispositions) return null; try { return JSON.parse(readFileSync(opt.dispositions, "utf8")); } catch { return {}; } })();
  let undispositioned = 0, waived = 0, claimedFixed = 0;
  if (opt.gate) for (const f of all) {
    if (f.severity !== "warn" || !GATE_CLASS.test(f.id)) continue;
    const d = disp && (disp[`${f.id}|${f.screen || f.file}`] || disp[f.id]);
    if (d && d.status === "waived" && typeof d.reason === "string" && d.reason.trim().length >= 10) { f.disposition = `waived: ${d.reason.trim()}`; waived++; continue; }
    if (d && d.status === "fixed") { f.severity = "error"; f.disposition = "claimed fixed — still fires"; claimedFixed++; continue; }
    f.severity = "error"; f.disposition = d ? "waiver without a reason (≥10 chars)" : "undispositioned — fix it or waive it with a reason in the dispositions file"; undispositioned++;
  }
  const errors = all.filter(x => x.severity === "error");
  const report = {
    skill: "design-lint", files: files.length,
    detectorsRun: DETECTORS.length + CAPTURE_DETECTORS.length + UX_DETECTORS.length, detectorsTotal: 74, // 57 + D-UX-01~08·10~17 (16) + D-A11Y-04
    summary: { error: errors.length, warn: all.length - errors.length },
    verdict: errors.length ? "FAIL" : "PASS",
    tokenHygiene: ctx.tokenColors.size || ctx.tokenPx.size ? "checked" : "skipped (no --tokens/--token-source)",
    // Allow-set provenance + size. Sizes are reported because neither a collapse (0 → hygiene
    // silently off) nor an over-expansion (prose values swallowed into the allow-set) was
    // visible before; `structured:false` says the verdict rests on whole-document scraping.
    tokenSets: {
      colors: ctx.tokenSets.colors.size, px: ctx.tokenSets.px.size,
      structured: ctx.tokenSets.structured, sources: ctx.tokenSets.sources,
      ...(ctx.tokenSets.unreadable.length ? { unreadable: ctx.tokenSets.unreadable } : {}),
      ...(ctx.tokenSets.sources.some(x => x.startsWith("doc-unstructured:")) ? { note: "unstructured document harvest — every hex/px anywhere in the doc (prose, tables, known-violation lists) is allow-listed; pass --token-source <css> or mark a <!-- design-lint:tokens --> region" } : {}),
    },
    observed: ctx.observed.length ? "checked" : "skipped — Group A inactive (contrast D-COLOR-05/06, target D-A11Y-02, max-width D-SPACE-03, structure D-LAYOUT-03/04, runtime overflow D-LAYOUT-08~11 need --observed)",
    captures: captures.length ? captures.map(({ p, c }) => c ? { file: p, route: c.route, vw: c.vw, inflated: c.stress ? c.stress.inflated : null, mode: c.stress ? c.stress.mode : null, states: c.states ? (c.states.pending && c.states.pending.held ? "observed" : "not observable (no client data requests — see L1 static check)") : "skipped",
      // UX-law coverage per capture — "no-claim" is not a pass
      proximity: c.vw >= 1024 ? (((c.base || {}).rows || []).filter(r => r.y != null).length >= 3 && ((c.base || {}).gaps || []).length ? "measured" : "no-claim (fewer than 3 rows or no stacked groups)") : "skipped (viewport)",
      primary: (() => { const d = declaredPrimary(ctx, c.route); return d === "none" ? "declared none (viewing screen)" : d ? `declared "${d.label}"` : (uxBrief ? "route not in UX-BRIEF 7-1 — count rule only" : "no UX-BRIEF — count rule only"); })() } : { file: p, unreadable: true }) : undefined,
    uxBrief: uxBrief ? { path: uxBrief.path, version: uxBrief.version, rows: uxBrief.rows.length, ...(uxBrief.unreadable ? { unreadable: uxBrief.unreadable } : {}) } : null,
    laws: (() => { const m = {}; for (const f of all) if (f.law) m[f.law] = (m[f.law] || 0) + 1; return m; })(),
    dispositions: opt.gate ? { file: opt.dispositions, undispositioned, waived, claimedFixed } : undefined,
    gated: opt.gate, strict: opt.strict, gateRuntime: opt.gateRuntime, gateLayout: opt.gateLayout, gateUx: opt.gateUx,
    findings: all,
  };
  if (opt.md) process.stderr.write(renderMd(report));
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  // Contract: standalone = pure reporter (always exit 0; verdict lives in JSON).
  // Only --gate makes an error-severity finding a non-zero exit, so a caller
  // pipeline can block on it without standalone runs gating.
  process.exit(opt.gate && errors.length ? 1 : 0);
}

function renderMd(r) {
  const t = r.tokenSets || {};
  const prov = t.sources && t.sources.length ? ` · tokens ${t.colors} color/${t.px} px [${t.structured ? "structured" : "UNSTRUCTURED doc scrape"}] ← ${t.sources.join(" + ")}` : "";
  let s = `\n# design-lint — ${r.verdict}\n${r.summary.error} error · ${r.summary.warn} warn · token-hygiene ${r.tokenHygiene}${prov}\n`;
  // UX-law findings read as "screen · law — what → fix"; the id stays at the end for cross-reference.
  for (const f of r.findings) s += (f.law
    ? `- [${f.severity}] ${f.screen || f.file} · **${f.law}** — ${f.msg} → ${f.fix}  (\`${f.id}\`)\n    ${f.evidence}\n`
    : `- [${f.severity}] \`${f.id}\` ${f.msg} — ${f.file}\n    ${f.evidence}\n`) + (f.disposition ? `    ↳ ${f.disposition}\n` : "");
  if (r.dispositions) s += `\ndispositions: ${r.dispositions.undispositioned} undispositioned (error) · ${r.dispositions.waived} waived · ${r.dispositions.claimedFixed} claimed-fixed-still-firing (error)\n`;
  if (r.laws && Object.keys(r.laws).length) s += `\nby law: ${Object.entries(r.laws).map(([k, v]) => `${k} ${v}`).join(" · ")}\n`;
  return s + "\n";
}

// import guard: run as CLI only when invoked directly (so OBSERVE_SNIPPET can be imported by tests).
// Compare realpaths, not raw strings — when invoked via a symlinked path (e.g. ~/.claude → a
// junction/share), process.argv[1] keeps the symlink path while import.meta.url resolves to the
// real path, so a `===` check silently never runs (pipeline gate dies as a no-op). realpathSync
// canonicalizes both sides; falls back to the raw compare if either path can't be resolved.
function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  try { return realpathSync(entry) === realpathSync(self); }
  catch { return entry === self; }
}
if (isMainModule()) run(process.argv.slice(2));
