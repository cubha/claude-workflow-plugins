#!/usr/bin/env node
// 테스트 범위와 개발 서버 상태를 한 번에 확인한다. 읽기 전용이며 서버를 켜거나 스크립트를 실행하지 않는다.
// 사용: node preflight.mjs [--url http://localhost:3000/path]
// 종료 코드: 0 서버 응답 있음 / 1 서버 응답 없음·주소 모름 / 2 실행 오류
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

const git = (...a) => { try { return execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean); } catch { return null; } };
function changed() {
  if (git('rev-parse', '--git-dir') === null) return { source: 'none', files: [] };
  const work = [...(git('diff', '--name-only', '--relative', '-z') ?? []), ...(git('diff', '--cached', '--name-only', '--relative', '-z') ?? []), ...(git('ls-files', '-o', '--exclude-standard', '-z') ?? [])];
  if (work.length) return { source: 'working-tree', files: [...new Set(work)].sort() };
  // --root: 커밋이 1개뿐인 저장소에서도 동작한다. -m --first-parent: 머지 커밋도 파일이 나온다.
  const last = git('diff-tree', '--root', '--no-commit-id', '--name-only', '--relative', '-r', '-m', '--first-parent', '-z', 'HEAD') ?? [];
  return { source: last.length ? 'last-commit' : 'none', files: [...new Set(last)].sort() };
}
const DEFAULT_PORT = [[/\bnext\b/, 3000], [/\bnuxt\b/, 3000], [/\bastro\b/, 4321], [/\bng serve\b/, 4200], [/\breact-scripts\b/, 3000], [/\bvite\b/, 5173]];
function devServer() {
  if (!existsSync('package.json')) return null;
  const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts ?? {};
  const name = ['dev', 'start', 'serve'].find((k) => scripts[k]);
  if (!name) return null;
  const command = scripts[name];
  const p = /(?:--port[= ]|-p[= ]?|\bPORT=)(\d{2,5})\b/.exec(command);
  return { script: name, command, port: p ? +p[1] : DEFAULT_PORT.find(([re]) => re.test(command))?.[1] ?? null, portSource: p ? 'script' : 'framework-default' };
}
async function probe(url) {
  try { const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) }); return { url, reachable: true, status: r.status }; }
  catch (e) { return { url, reachable: false, error: e.cause?.code ?? e.name }; }
}
try {
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 2 && args[0] === '--url')) throw new Error('사용법: preflight.mjs [--url <주소>]');
  if (args[1] && !/^https?:$/.test(new URL(args[1]).protocol)) throw new Error('http(s) 주소만 확인합니다');
  if (args[1] && (new URL(args[1]).username || new URL(args[1]).password)) throw new Error('주소에 아이디·비밀번호를 넣지 않습니다');
  const dev = devServer();
  const url = args[1] ?? (dev?.port ? `http://localhost:${dev.port}/` : null);
  const server = url ? await probe(url) : { url: null, reachable: false, error: 'PORT_UNKNOWN' };
  console.log(JSON.stringify({ changed: changed(), dev, server }, null, 2));
  process.exitCode = server.reachable ? 0 : 1;
} catch (e) { console.error(`preflight 실패: ${e.message}`); process.exitCode = 2; }
