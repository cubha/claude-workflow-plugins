// 실행: node --test tests/*.test.mjs     임시 폴더에 스텁 저장소를 만들어 각 스킬의 스크립트를 실제로 돌린다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, readdirSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

const ROOT = resolve(import.meta.dirname, '..');
const S = (skill, file) => join(ROOT, 'plugins', skill, 'skills', skill, 'scripts', file);
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const run = (script, args, cwd) => { const r = spawnSync('node', [script, ...args], { cwd, encoding: 'utf8', env: ENV }); return { code: r.status, out: r.stdout, err: r.stderr }; };
function repo(t, files = {}, { git = true, commit = true } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'skills-')); t.after(() => rmSync(d, { recursive: true, force: true }));
  const g = (...a) => execFileSync('git', a, { cwd: d, env: ENV, encoding: 'utf8', stdio: 'pipe' });
  const w = (f, c) => { mkdirSync(dirname(join(d, f)), { recursive: true }); writeFileSync(join(d, f), c); };
  if (git) g('init', '-q', '-b', 'main');
  for (const [f, c] of Object.entries(files)) w(f, c);
  if (git && commit) { g('add', '-A'); g('commit', '-q', '--allow-empty', '-m', 'init'); }
  return { d, g, w };
}
// 저장소 자체가 비밀값 검사에 걸리지 않도록 이어 붙여 만든다
const AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP';
const GH = 'ghp_' + 'a1B2'.repeat(10);
const SCAN = S('ship', 'secret-scan.mjs'), LOGS = S('debugger', 'debug-logs.mjs'), TOK = S('init-design', 'extract-tokens.mjs'), PRE = S('unit-test', 'preflight.mjs');

test('secret-scan: 깨끗한 변경은 0', (t) => {
  const r = repo(t, { 'a.js': 'x\n' }); r.w('a.js', 'const token = process.env.API_TOKEN;\n'); r.w('.env.example', 'KEY=\n');
  assert.equal(run(SCAN, [], r.d).code, 0);
});
test('secret-scan: 수정·새 파일·한글 경로·하위 폴더 실행을 모두 잡고 값은 가린다', (t) => {
  const r = repo(t, { 'a.js': 'x\n' }); r.w('a.js', `x\nk="${AWS}"\n`); r.w('폴더/새 파일.js', `y\n\nk="${GH}"\n`);
  const o = run(SCAN, [], join(r.d, '폴더'));
  assert.equal(o.code, 1); assert.match(o.out, /a\.js:2 {2}aws-access-key/); assert.match(o.out, /폴더\/새 파일\.js:3 {2}github-token/);
  assert.ok(!o.out.includes(AWS) && !o.out.includes(GH));
});
test('secret-scan: 이미 있던 값·삭제된 값은 제외', (t) => {
  const r = repo(t, { 'a.js': `k="${AWS}"\nz\n`, 'b.js': `k="${GH}"\n` }); r.w('a.js', `k="${AWS}"\nz2\n`); r.w('b.js', '\n');
  assert.equal(run(SCAN, [], r.d).code, 0);
});
test('secret-scan: 파일 이름 검사', (t) => {
  const r = repo(t); for (const f of ['.env', '.env.local', 'k/server.pem', 'credentials.json']) r.w(f, 'x\n');
  assert.equal((run(SCAN, [], r.d).out.match(/sensitive-file/g) ?? []).length, 4);
});
test('secret-scan: 머리말처럼 보이는 추가 줄이 파일명을 바꾸지 못한다', (t) => {
  const r = repo(t, { 'a.txt': 'x\n' }); r.w('a.txt', `++ b/fake.txt\n${AWS}\n`);
  assert.match(run(SCAN, [], r.d).out, /a\.txt:2/);
});
test('secret-scan: 첫 커밋 전 스테이징된 파일', (t) => {
  const r = repo(t, { 'a.js': `k="${AWS}"\n` }, { commit: false }); r.g('add', '-A');
  assert.equal(run(SCAN, [], r.d).code, 1);
});
test('secret-scan: --base는 넣었다 지운 미push 커밋도 잡는다', (t) => {
  const r = repo(t, { 'a.js': 'x\n' }); r.g('switch', '-qc', 'f'); r.w('a.js', AWS); r.g('commit', '-qam', '1'); r.w('a.js', 'x\n'); r.g('commit', '-qam', '2');
  assert.equal(run(SCAN, [], r.d).code, 0); assert.equal(run(SCAN, ['--base', 'main'], r.d).code, 1);
});
test('secret-scan: DB 주소 비밀번호는 잡고 로컬·자리표시자는 통과', (t) => {
  const r = repo(t); r.w('a', 'postgres://u:hunter2pw' + '@db.prod.io/x\n'); assert.equal(run(SCAN, [], r.d).code, 1);
  r.w('a', 'postgres://postgres:postgres' + '@localhost:5432/x\npostgres://u:${PW}' + '@h.io/x\n'); assert.equal(run(SCAN, [], r.d).code, 0);
});
test('secret-scan: 바이너리로 취급되는 추적 파일도 잡는다', (t) => {
  const r = repo(t, { 'a.bin': 'x\0\n', 'b.js': 'x\n', '.gitattributes': '*.js -diff\n' }); r.w('a.bin', `x\0\n${AWS}\n`); r.w('b.js', `k="${GH}"\n`);
  const o = run(SCAN, [], r.d); assert.equal(o.code, 1); assert.match(o.out, /a\.bin:2/); assert.match(o.out, /b\.js:1/); assert.ok(!o.out.includes(GH.slice(0, 5)));
  r.w('b.js', Buffer.from(`k="${GH}"\n`, 'utf16le')); assert.match(run(SCAN, [], r.d).out, /b\.js:1/);
});
test('secret-scan: 충돌 해결 중 넣은 값은 잡고, 합친 main의 기존 값은 제외', (t) => {
  const r = repo(t, { 'a.js': 'x\n' }); r.g('switch', '-qc', 'f'); r.w('a.js', 'f\n'); r.g('commit', '-qam', 'f');
  r.g('switch', '-q', 'main'); r.w('a.js', 'm\n'); r.w('old.js', `k="${GH}"\n`); r.g('add', '-A'); r.g('commit', '-qm', 'm'); r.g('switch', '-q', 'f');
  assert.throws(() => r.g('merge', 'main')); r.w('a.js', 'f\nm\n'); r.g('add', '-A'); r.g('commit', '-qm', 'merge');
  assert.equal(run(SCAN, ['--base', 'main'], r.d).code, 0);
  r.w('a.js', `f\nm\n${AWS}\n`); r.w('.env', 'x\n'); r.g('add', '-A'); r.g('commit', '-q', '--amend', '--no-edit');
  const o = run(SCAN, ['--base', 'main'], r.d); assert.equal(o.code, 1); assert.match(o.out, /a\.js:\d+ {2}aws/); assert.match(o.out, /\.env {2}sensitive-file/);
});
test('secret-scan·extract-tokens: 1MB짜리 한 줄에서 멈추지 않는다', (t) => {
  const r = repo(t, { 'a.js': 'x\n', 'b.js': 'x\n', 'src/a.css': `a{color:red${' '.repeat(1e6)}x}` }); r.w('a.js', 'a.'.repeat(5e5)); r.w('b.js', 'password'.repeat(125e3));
  const s = Date.now(); assert.equal(run(SCAN, [], r.d).code, 0); assert.equal(run(TOK, [], r.d).code, 0); assert.ok(Date.now() - s < 10000, `${Date.now() - s}ms`);
});
test('secret-scan: 같은 줄의 자리표시자 뒤 실제 값, 1MB 넘는 새 파일, HEAD라는 파일', (t) => {
  const r = repo(t); const v = 'Zq8vK3mP9xL2' + 'nR7tY4w'; r.w('a.json', `{"api_key":"your-api-key-here-123","secret":"${v}"}\n`); r.w('HEAD', 'x\n');
  r.w('b.txt', 'postgres://postgres:postgres' + '@localhost/x postgres://admin:' + v + '@db.prod.io/x\n'); r.w('dump.sql', 'x\n'.repeat(8e5) + AWS);
  const o = run(SCAN, [], r.d).out; assert.match(o, /a\.json:1/); assert.match(o, /b\.txt:1 {2}url-password/); assert.match(o, /dump\.sql:800001/);
});
test('extract-tokens: SCSS 줄 주석, 테두리 색, 닫히지 않은 style 반복', (t) => {
  const r = repo(t, { 'src/a.scss': "// it's red\n.x{color:#d94f3a; // main\n padding:8px;background:url(//c.io/a.png)}\n// n\n@keyframes spin{}\n",
    'src/b.vue': '<style lang="scss">// it\'s\n.y{color:#abcdef}</style><p>PR #123</p><i style="outline:2px dashed #123456"/>', 'src/c.html': '<style>'.repeat(15e4) }, { git: false });
  const s = Date.now(); const j = JSON.parse(run(TOK, [], r.d).out); assert.ok(Date.now() - s < 10000);
  assert.deepEqual(j.hardcoded.colors.map((c) => c.value).sort(), ['#123456', '#abcdef', '#d94f3a']);
  assert.deepEqual(j.hardcoded.spacing.map((c) => c.value), ['8px']); assert.deepEqual(j.keyframes, ['spin']); assert.deepEqual(j.utilityClasses, ['.x', '.y']);
});
test('secret-scan: 검사 실패는 2', (t) => {
  const r = repo(t); assert.equal(run(SCAN, ['--base', 'nope'], r.d).code, 2); assert.equal(run(SCAN, ['--x'], r.d).code, 2);
  assert.equal(run(SCAN, [], repo(t, {}, { git: false }).d).code, 2);
});

const M = '// [DEBUG-INSERTED]';
test('debug-logs: 짝만 지우고 기존 로그·CRLF 보존', (t) => {
  const src = `a();\r\n  ${M}\r\n  console.log('[DEBUG] x (', f(1));\r\nconsole.log('[DEBUG] 기존');\r\n`;
  const r = repo(t, { 'a.jsx': src, 'p.py': "def f():\n    # [DEBUG-INSERTED]\n    print(f'[DEBUG] {x}')\n    return 1\n", 'K.kts': `${M}\nLog.d("T", "[DEBUG] $x")\nz()\n` });
  assert.equal(run(LOGS, ['check'], r.d).code, 1);
  const p = run(LOGS, ['preview'], r.d); assert.equal(p.code, 0); assert.match(p.out, /제거 예정 로그 3개/); assert.equal(readFileSync(join(r.d, 'a.jsx'), 'utf8'), src);
  assert.equal(run(LOGS, ['clean'], r.d).code, 0);
  assert.equal(readFileSync(join(r.d, 'a.jsx'), 'utf8'), "a();\r\nconsole.log('[DEBUG] 기존');\r\n");
  assert.equal(readFileSync(join(r.d, 'p.py'), 'utf8'), 'def f():\n    return 1\n'); assert.equal(readFileSync(join(r.d, 'K.kts'), 'utf8'), 'z()\n');
  assert.equal(run(LOGS, ['check'], r.d).code, 0);
});
test('debug-logs: 확실하지 않은 줄은 남긴다', (t) => {
  const bad = { 'multi.js': `${M}\nconsole.log('[DEBUG]',\n  x);\n`, 'work.js': `${M}\nconsole.log('[DEBUG]'); save();\n`, 'nolog.js': `${M}\nsave();\n`, 'fn.js': `${M}\nsave('[DEBUG]');\n`, 'eof.js': M };
  const r = repo(t, bad); const o = run(LOGS, ['clean'], r.d);
  assert.equal(o.code, 1); assert.match(o.out, /수동 확인 5개/);
  for (const [f, c] of Object.entries(bad)) assert.equal(readFileSync(join(r.d, f), 'utf8'), c);
});
test('debug-logs: UTF-8이 아닌 파일의 바이트를 보존하고 심볼릭 링크는 건드리지 않는다', (t) => {
  const euc = Buffer.from([0xb0, 0xa1, 0x0a]); const log = Buffer.from(`${M}\nlog.debug("[DEBUG]");\n`);
  const out = repo(t, { 'victim.js': `${M}\nconsole.log('[DEBUG]');\n` }, { git: false }); const r = repo(t, { 'A.java': Buffer.concat([euc, log, euc]) });
  symlinkSync(join(out.d, 'victim.js'), join(r.d, 'link.js')); r.g('add', '-A');
  assert.equal(run(LOGS, ['clean'], r.d).code, 0); assert.deepEqual(readFileSync(join(r.d, 'A.java')), Buffer.concat([euc, euc]));
  assert.match(readFileSync(join(out.d, 'victim.js'), 'utf8'), /DEBUG-INSERTED/);
});
test('debug-logs: git이 아니어도 동작하고 node_modules는 건너뛴다', (t) => {
  const r = repo(t, { 'a.ts': `${M}\nconsole.log('[DEBUG]');\n`, 'node_modules/x.js': `${M}\nconsole.log('[DEBUG]');\n` }, { git: false });
  assert.match(run(LOGS, ['clean'], r.d).out, /파일 1개/); assert.equal(run(LOGS, ['bad'], r.d).code, 2);
});

test('extract-tokens: 변수·테마·색·간격 집계', (t) => {
  const r = repo(t, {
    'src/globals.css': '/* #111111 */\n:root{--bg:#fff;--img:url("data:a;b{c}")}\n[data-theme="dark"]{--bg:#000}\n@theme{--color-x:oklch(0.5 0.1 20)}\n.btn{color:#D94F3A;padding:8px calc(4px + 1px);border-radius:6px}\n.a .b{margin:0}\n@keyframes spin{to{opacity:1}}\n',
    'src/a.tsx': '<a href="#abc">#123</a>; const s={color:"#d94f3a"}; <i className="bg-[#0d0d0d]"/>', 'src/a.test.tsx': '"#999999"', 'tailwind.config.ts': '',
  }, { git: false });
  const o = run(TOK, [], r.d); assert.equal(o.code, 0, o.err); const j = JSON.parse(o.out);
  assert.deepEqual(j.customProperties.map((p) => [p.name, p.scope]), [['--bg', ':root'], ['--img', ':root'], ['--bg', '[data-theme="dark"]'], ['--color-x', '@theme']]);
  assert.deepEqual(j.hardcoded.colors.map((c) => [c.value, c.count]), [['#d94f3a', 2], ['#0d0d0d', 1]]);
  assert.deepEqual(j.hardcoded.spacing.map((c) => c.value).sort(), ['8px', 'calc(4px + 1px)']);
  assert.deepEqual(j.utilityClasses, ['.btn']); assert.deepEqual(j.keyframes, ['spin']); assert.deepEqual(j.configFiles, ['tailwind.config.ts']);
  assert.equal(run(TOK, ['없음'], r.d).code, 2);
});

test('preflight: 커밋 1개·새 파일·포트 추정', (t) => {
  const r = repo(t, { 'package.json': '{"scripts":{"dev":"next dev -p 39471"}}', '한글.tsx': '' });
  let o = run(PRE, [], r.d); assert.equal(o.code, 1); let j = JSON.parse(o.out);
  assert.equal(j.changed.source, 'last-commit'); assert.deepEqual(j.changed.files, ['package.json', '한글.tsx']); assert.equal(j.dev.port, 39471);
  r.w('new.ts', ''); j = JSON.parse(run(PRE, [], r.d).out); assert.deepEqual(j.changed, { source: 'working-tree', files: ['new.ts'] });
});
test('preflight: git·package.json 없음, 잘못된 주소', (t) => {
  const r = repo(t, {}, { git: false }); const j = JSON.parse(run(PRE, [], r.d).out);
  assert.equal(j.changed.source, 'none'); assert.equal(j.server.error, 'PORT_UNKNOWN'); assert.equal(run(PRE, ['--url', 'file:///etc/passwd'], r.d).code, 2); assert.equal(run(PRE, ['--url', 'http://u:p@localhost/'], r.d).code, 2);
});
test('preflight: 서버가 떠 있으면 0', async (t) => {
  const srv = createServer((_, res) => { res.statusCode = 404; res.end(); }); await new Promise((ok) => srv.listen(0, '127.0.0.1', ok)); t.after(() => srv.close());
  const p = spawn('node', [PRE, '--url', `http://127.0.0.1:${srv.address().port}/`], { cwd: repo(t).d }); let out = ''; p.stdout.on('data', (c) => (out += c));
  const code = await new Promise((ok) => p.on('close', ok)); assert.equal(code, 0); assert.equal(JSON.parse(out).server.status, 404);
});

test('design-lint: 동봉 예제가 설명대로 판정된다', () => {
  const a = join(ROOT, 'plugins/design-lint/skills/design-lint/assets'); const L = S('design-lint', 'design-lint.mjs');
  const go = (f) => run(L, [join(a, f), '--token-source', join(a, 'example-tokens.css'), '--gate'], ROOT);
  assert.equal(go('example-pass.html').code, 0, go('example-pass.html').out); assert.equal(go('example-fail.html').code, 1);
});

test('모든 스킬: 버전이 plugin.json과 같고, 본문이 가리키는 동봉 파일이 실제로 있다', () => {
  for (const n of readdirSync(join(ROOT, 'plugins'))) {
    const dir = join(ROOT, 'plugins', n, 'skills', n); const md = readFileSync(join(dir, 'SKILL.md'), 'utf8');
    const v = JSON.parse(readFileSync(join(ROOT, 'plugins', n, '.claude-plugin/plugin.json'), 'utf8')).version;
    assert.equal(/^---\n[\s\S]*?^ {2}version: "([^"]+)"$[\s\S]*?^---$/m.exec(md)?.[1], v, `${n} 버전`);
    for (const m of md.matchAll(/(?:\$\{CLAUDE_SKILL_DIR\}\/|[`(])((?:scripts|references|assets)\/[\w.-]+)/g)) assert.ok(existsSync(join(dir, m[1])), `${n}: ${m[1]}`);
    assert.ok(!md.includes('${SKILL_DIR}'), `${n}: 치환되지 않는 경로 변수`);
  }
});
