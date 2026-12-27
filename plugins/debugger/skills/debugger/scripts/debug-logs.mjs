#!/usr/bin/env node
// [DEBUG-INSERTED] 마커와 바로 아래 로그 한 줄만 제거한다. 한 줄 로그로 확실하지 않으면 지우지 않고 알린다.
// 사용: node debug-logs.mjs check|preview|clean [경로...]
// 종료 코드: 0 남은 마커 없음(preview는 전부 자동 제거 가능) / 1 남아 있음·수동 확인 필요 / 2 실행 오류
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, statSync, lstatSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const EXT = /\.(?:[cm]?[jt]sx?|vue|svelte|py|java|kts?)$/;
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'out', 'target', 'vendor', '__pycache__', '.venv', 'venv']);
const TAG = '[DEBUG-INSERTED]';
const MARK = /^\s*(?:\/\/|#)\s*\[DEBUG-INSERTED\]\s*$/;

function walk(p, out) {
  const st = statSync(p);
  if (st.isFile()) { out.push(p); return; }
  for (const e of readdirSync(p, { withFileTypes: true })) {
    if (e.isDirectory() ? !SKIP.has(e.name) : e.isFile() && EXT.test(e.name)) e.isDirectory() ? walk(join(p, e.name), out) : out.push(join(p, e.name));
  }
}
function list(paths) {
  if (paths.length) { const out = []; paths.forEach((p) => walk(resolve(p), out)); return out; }
  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\r?\n$/, '');
    // -co: 새로 만든 파일도 포함, .gitignore 대상은 제외
    return [...new Set(execFileSync('git', ['-C', root, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0'))]
      .filter((f) => f && EXT.test(f)).map((f) => join(root, f))
      .filter((f) => lstatSync(f, { throwIfNoEntry: false })?.isFile()); // 심볼릭 링크는 저장소 밖을 가리킬 수 있어 제외
  } catch { const out = []; walk(process.cwd(), out); return out; }
}

// `호출이름(...)` 하나로만 된 줄인지 확인. 뒤에 다른 코드가 있거나 여러 줄로 이어지면 false.
function isSingleLogCall(line) {
  const s = line.trim();
  if (!s.includes('[DEBUG]')) return false;
  const open = s.indexOf('(');
  const name = s.slice(0, open);
  if (open < 1 || !/^[\w.$]+$/.test(name) || !/(?:^|\.)(?:console|print|println|printf|log|logger|logging|debug|Log|LOG|LOGGER|Timber)(?:\.|$)/.test(name)) return false;
  let depth = 0, q = '';
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '\\') i++; else if (c === q) q = ''; continue; }
    if (c === '"' || c === "'" || c === '`') q = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return /^\s*;?\s*$/.test(s.slice(i + 1));
  }
  return false;
}

try {
  const [mode, ...paths] = process.argv.slice(2);
  if (!['check', 'preview', 'clean'].includes(mode)) throw new Error('사용법: debug-logs.mjs check|preview|clean [경로...]');
  let removed = 0, left = 0;
  const touched = [];
  for (const file of list(paths)) {
    let text;
    // latin1: 바이트를 그대로 왕복시켜 EUC-KR 등 UTF-8이 아닌 파일도 망가뜨리지 않는다
    try { text = readFileSync(file, 'latin1'); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (!text.includes(TAG)) continue;
    const lines = text.split('\n'); // \r은 줄에 남겨 원래 줄바꿈을 보존한다
    const keep = [];
    const name = relative(process.cwd(), file);
    let n = 0;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes(TAG)) { keep.push(lines[i]); continue; }
      if (mode === 'check') { console.log(`[남음] ${name}:${i + 1}`); left++; continue; }
      if (MARK.test(lines[i]) && i + 1 < lines.length && isSingleLogCall(lines[i + 1])) {
        console.log(`- ${name}:${i + 1}  ${Buffer.from(lines[i + 1], 'latin1').toString('utf8').trim()}`);
        n++; i++; continue;
      }
      console.log(`[수동 확인] ${name}:${i + 1}  아래 줄이 한 줄짜리 디버그 로그가 아님`);
      left++; keep.push(lines[i]);
    }
    if (n) { removed += n; touched.push(name); if (mode === 'clean') writeFileSync(file, keep.join('\n'), 'latin1'); }
  }
  if (mode === 'check') console.log(`남은 마커 ${left}개`);
  else console.log(`${mode === 'clean' ? '제거한' : '제거 예정'} 로그 ${removed}개 / 파일 ${touched.length}개 / 수동 확인 ${left}개`);
  process.exit(left ? 1 : 0);
} catch (e) { console.error(`debug-logs 실패: ${e.message}`); process.exit(2); }
