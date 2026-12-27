#!/usr/bin/env node
// 커밋·push 직전 비밀값 검사. 추가된 줄만 본다(이미 저장소에 있던 값은 대상 아님).
// 사용: node secret-scan.mjs [--base <ref>]   --base: <ref>..HEAD의 미push 커밋도 검사
// 종료 코드: 0 없음 / 1 발견 / 2 검사 실패(통과로 취급 금지)
import { execFileSync } from 'node:child_process';
import { readFileSync, lstatSync } from 'node:fs';
import { join, basename } from 'node:path';

const MAX = 100 * 1024 * 1024;
const git = (...a) => execFileSync('git', ['-c', 'core.quotePath=false', ...a], { encoding: 'utf8', maxBuffer: 1 << 29, stdio: ['ignore', 'pipe', 'pipe'] });
// --text: NUL이 있거나 .gitattributes에 -diff로 지정된 파일도 내용을 본다
const DIFF = ['--text', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '-U0'];

const RULES = [
  ['private-key', /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}/],
  ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['openai-key', /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/],
  ['stripe-live-key', /\b[sr]k_live_[A-Za-z0-9]{16,}/],
  ['supabase-secret', /\bsb_secret_[A-Za-z0-9_-]{16,}/],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/],
];
// 형식이 정해지지 않은 값: 자리표시자·환경변수 참조는 제외한다. 반복 횟수 상한은 긴 한 줄에서 멈추지 않기 위한 것
const ASSIGN = /(?:api[_-]?key|secret|token|passwd|password|private[_-]?key)[A-Za-z0-9_-]{0,64}["']?\s{0,20}[:=]\s{0,20}(["'`])([^"'`\s]{12,4096})\1/gi;
const DB_URL = /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@"']{1,256}:([^\s@"'/]{1,256})@([^\s:/"'?]{1,256})/gi;
const PLACEHOLDER = /example|sample|placeholder|change[_-]?me|your[_-]|dummy|x{4,}|\*{3,}|\$\{|\{\{|^\$|^<|process\.env|import\.meta/i;
const LOCAL = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|db|postgres|redis|mysql|mongo)$/i;

function badName(path) {
  const n = basename(path).toLowerCase();
  if (/\.(?:example|sample|template|dist)$/.test(n)) return false;
  return /^\.env(?:\..+)?$/.test(n) || /\.(?:pem|p12|pfx|jks|keystore)$/.test(n) || /^id_(?:rsa|dsa|ecdsa|ed25519)$/.test(n)
    || /^(?:credentials|secrets?|service[-_]?account.*)\.(?:json|ya?ml|toml|ini)$/.test(n) || n === 'credentials' || n === '.netrc';
}
function matchLine(raw) {
  const text = raw.replaceAll('\0', ''); // UTF-16 파일의 영문도 읽는다
  for (const [id, re] of RULES) { const m = re.exec(text); if (m) return [id, m[0]]; }
  // 한 줄에 자리표시자와 실제 값이 함께 있을 수 있어 전부 본다
  for (const a of text.matchAll(ASSIGN)) if (!PLACEHOLDER.test(a[2])) return ['secret-assignment', a[2]];
  for (const u of text.matchAll(DB_URL)) if (!PLACEHOLDER.test(u[1]) && !LOCAL.test(u[2])) return ['url-password', u[1]];
  return null;
}
const mask = (s) => `(${s.length}자)`;
const show = (s) => s.replace(/[\x00-\x1f\x7f]/g, '?'); // 파일 이름의 줄바꿈으로 출력을 꾸미지 못하게

const findings = [];
const skipped = [];
let incomplete = false;
const seen = new Set();
function add(file, line, rule, value) {
  const key = `${file}:${line}:${rule}`;
  if (!seen.has(key)) { seen.add(key); findings.push({ file, line, rule, value }); }
}

// 줄 수를 세며 읽는다. 내용이 "++ b/..."인 추가 줄을 파일 머리말로 오인하지 않기 위해서다.
function scanDiff(diff) {
  let file = '', line = 0, del = 0, plus = 0;
  for (const l of diff.split('\n')) {
    if (del > 0 && l[0] === '-') { del--; continue; }
    if (plus > 0 && l[0] === '+') {
      const hit = matchLine(l.slice(1));
      if (hit) add(file, line, hit[0], mask(hit[1]));
      line++; plus--; continue;
    }
    const h = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (h) { del = +(h[1] ?? 1); line = +h[2]; plus = +(h[3] ?? 1); continue; }
    if (l.startsWith('+++ ')) file = l.slice(4).replace(/^"|"?\t?$/g, '').replace(/^b\//, '');
  }
}
const names = (...a) => git(...a).split('\0').filter(Boolean);

try {
  const args = process.argv.slice(2);
  let base = null;
  if (args[0] === '--base' && args[1] && !args[1].startsWith('-') && args.length === 2) base = args[1];
  else if (args.length) throw new Error('사용법: secret-scan.mjs [--base <ref>]');

  const root = git('rev-parse', '--show-toplevel').replace(/\r?\n$/, '');
  process.chdir(root);
  let head = 'HEAD';
  try { git('rev-parse', '--verify', '-q', 'HEAD'); } catch { head = git('hash-object', '-t', 'tree', '--stdin').trim(); }

  for (const f of names('diff', '--name-only', '-z', '--diff-filter=ACMRT', head, '--')) if (badName(f)) add(f, 0, 'sensitive-file', '파일 이름');
  scanDiff(git('diff', ...DIFF, head, '--'));

  for (const f of names('ls-files', '-o', '--exclude-standard', '-z')) {
    if (badName(f)) { add(f, 0, 'sensitive-file', '파일 이름'); continue; }
    const st = lstatSync(join(root, f));
    if (!st.isFile()) { skipped.push(`${f} (일반 파일 아님)`); continue; }
    if (st.size > MAX) { skipped.push(`${f} (100MB 초과)`); incomplete = true; continue; }
    const buf = readFileSync(join(root, f));
    if (buf.includes(0)) skipped.push(`${f} (바이너리: 글자로 읽히는 부분만 검사)`);
    buf.toString('utf8').split('\n').forEach((t, i) => { const hit = matchLine(t); if (hit) add(f, i + 1, hit[0], mask(hit[1])); });
  }

  if (base) {
    git('rev-parse', '--verify', '-q', `${base}^{commit}`);
    // 병합 커밋은 충돌 해결로 달라진 부분만 본다(git 2.35+). 구버전이면 오류로 끝나 통과되지 않는다
    const merges = git('rev-list', '--merges', '-n1', `${base}..HEAD`).trim() ? ['--diff-merges=remerge'] : [];
    for (const f of names('log', ...merges, '--format=', '--name-only', '-z', '--diff-filter=ACMRT', `${base}..HEAD`, '--')) if (badName(f.trim())) add(f.trim(), 0, 'sensitive-file', '미push 커밋에 포함');
    scanDiff(git('log', '-p', ...merges, '--format=', ...DIFF, `${base}..HEAD`, '--'));
  }
} catch (e) {
  console.error(`secret-scan 실패: ${String(e.stderr || e.message).trim()}`);
  process.exit(2);
}

for (const s of skipped) console.log(`[검사 안 함] ${show(s)}`);
for (const f of findings) console.log(`[발견] ${show(f.file)}${f.line ? `:${f.line}` : ''}  ${f.rule}  ${f.value}`);
console.log(findings.length ? `비밀값 의심 ${findings.length}건` : '비밀값 의심 0건');
if (incomplete) console.log('검사하지 못한 파일이 있어 통과로 보지 않습니다');
process.exit(findings.length ? 1 : incomplete ? 2 : 0);
