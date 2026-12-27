#!/usr/bin/env node
// 스타일 값을 읽기 전용으로 집계해 JSON으로 출력한다. 역할 이름·통합 여부는 판단하지 않는다.
// 사용: node extract-tokens.mjs [경로=src]      종료 코드: 0 성공 / 2 실행 오류
// shortcut: tailwind.config와 Sass 변수는 해석하지 않음. 해당 파일은 configFiles 목록을 보고 직접 읽는다.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, basename } from 'node:path';

const SKIP = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', 'target']);
const CSS = /\.(?:css|scss|pcss)$/, CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html)$/, TEST = /\.(?:test|spec|stories)\./;
const COLOR = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\([^()]*\)/gi;

const files = [], configFiles = [], customProperties = [], utilityClasses = new Set(), keyframes = new Set();
const tally = { colors: new Map(), fontFamily: new Map(), fontSize: new Map(), fontWeight: new Map(), lineHeight: new Map(), spacing: new Map(), radius: new Map(), shadow: new Map(), motion: new Map() };
function count(kind, value, where) {
  const v = value.trim().replace(/\s+/g, ' ');
  if (!v || /var\(|^(?:inherit|initial|unset|none|auto|0|normal)$/i.test(v)) return;
  const e = tally[kind].get(v) ?? { count: 0, files: new Set() };
  e.count++; e.files.add(where); tally[kind].set(v, e);
}
function walk(p) {
  if (statSync(p).isFile()) { files.push(p); return; }
  for (const e of readdirSync(p, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP.has(e.name) && !e.name.startsWith('.')) walk(join(p, e.name)); }
    else if (/^tailwind\.config\./.test(e.name)) configFiles.push(join(p, e.name));
    else if (e.isFile() && (CSS.test(e.name) || CODE.test(e.name)) && !TEST.test(e.name)) files.push(join(p, e.name));
  }
}
const KIND = [
  [/^font-family$/, 'fontFamily'], [/^font-size$/, 'fontSize'], [/^font-weight$/, 'fontWeight'], [/^line-height$/, 'lineHeight'],
  [/^(?:margin|padding)(?:-|$)|^(?:row-|column-)?gap$/, 'spacing'], [/^border(?:-[a-z]+)*-radius$/, 'radius'],
  [/^box-shadow$/, 'shadow'], [/^(?:transition|animation)(?:-duration|-timing-function)?$/, 'motion'],
];
function decl(raw, scope, where) {
  const m = /^([-\w]+) ?: ?(.+)$/.exec(raw.trim().replace(/\s+/g, ' '));
  if (!m) return;
  const [, prop, val] = m;
  if (prop.startsWith('--')) { customProperties.push({ name: prop, value: val, scope: scope.join(' ') || '(없음)', file: where }); return; }
  const value = val.replace(/ ?!important$/, '');
  for (const c of value.match(COLOR) ?? []) count('colors', c.toLowerCase(), where);
  const k = KIND.find(([re]) => re.test(prop));
  if (k) (k[1] === 'spacing' ? value.split(/\s+(?![^(]*\))/) : [value]).forEach((v) => count(k[1], v, where));
}
// 따옴표·괄호 안의 ; { } 를 구분자로 보지 않는 최소 CSS 스캐너
function scanCss(src, where, scss = /\.scss$/.test(where)) {
  const s = src.replace(/\/\*[\s\S]*?\*\//g, ' ');
  const scope = [];
  let buf = '', q = '', par = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { buf += c; if (c === '\\') buf += s[++i] ?? ''; else if (c === q) q = ''; continue; }
    if (scss && c === '/' && s[i + 1] === '/' && !/[:(]/.test(s[i - 1] ?? '')) { while (i + 1 < s.length && s[i + 1] !== '\n') i++; continue; }
    if (c === '"' || c === "'") { q = c; buf += c; }
    else if (c === '(') { par++; buf += c; }
    else if (c === ')') { par = Math.max(0, par - 1); buf += c; }
    else if (par) buf += c;
    else if (c === '{') {
      const sel = buf.trim().replace(/\s+/g, ' '); scope.push(sel); buf = '';
      const kf = /^@(?:-\w+-)?keyframes\s+([\w-]+)/.exec(sel); if (kf) keyframes.add(kf[1]);
      for (const one of sel.split(',')) { const u = /^\s*\.([\w-]+)\s*$/.exec(one); if (u && !/\.module\./.test(where)) utilityClasses.add(`.${u[1]}`); }
    } else if (c === '}') { decl(buf, scope, where); buf = ''; scope.pop(); }
    else if (c === ';') { decl(buf, scope, where); buf = ''; }
    else buf += c;
  }
}
function scanCode(src, where) {
  let rest = '', at = 0;
  const low = src.toLowerCase();
  for (let a; (a = low.indexOf('<style', at)) >= 0;) {
    const b = src.indexOf('>', a), end = b < 0 ? -1 : low.indexOf('</style>', b);
    if (end < 0) break;
    scanCss(src.slice(b + 1, end), where, /lang=["']scss["']/.test(src.slice(a, b)));
    rest += src.slice(at, a) + ' '; at = end + 8;
  }
  rest += src.slice(at);
  // #abc 형태의 앵커·이슈 번호를 색으로 세지 않도록, 값 자리(따옴표·대괄호·콜론 뒤)에 있는 것만 센다
  for (const m of rest.matchAll(COLOR)) {
    const before = rest.slice(Math.max(0, m.index - 12), m.index);
    if (m[0][0] === '#' && (!/(?:["'`[:,(]|\b(?:solid|dashed|dotted|double|0|\d+(?:px|rem|em|%)))\s*$/.test(before) || /(?:href|to|id)=\{?["'`]$/.test(before))) continue;
    count('colors', m[0].toLowerCase(), where);
  }
}

try {
  if (process.argv.length > 3) throw new Error('사용법: extract-tokens.mjs [경로]');
  const root = process.argv[2] ?? 'src';
  walk(root);
  for (const e of readdirSync('.')) if (/^tailwind\.config\./.test(e) && !configFiles.some((f) => basename(f) === e)) configFiles.push(e);
  for (const f of files) { const w = relative('.', f); (CSS.test(f) ? scanCss : scanCode)(readFileSync(f, 'utf8'), w); }
  const dump = (m) => [...m].map(([value, e]) => ({ value, count: e.count, files: [...e.files].sort().slice(0, 5) })).sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : 1));
  console.log(JSON.stringify({
    scanned: files.length, configFiles, customProperties, keyframes: [...keyframes].sort(), utilityClasses: [...utilityClasses].sort(),
    hardcoded: Object.fromEntries(Object.entries(tally).map(([k, m]) => [k, dump(m)])),
  }, null, 2));
} catch (e) { console.error(`extract-tokens 실패: ${e.message}`); process.exit(2); }
