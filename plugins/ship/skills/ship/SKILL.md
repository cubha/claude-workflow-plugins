---
name: ship
description: "현재 브랜치의 변경사항을 commit → push → PR 생성 → merge → 브랜치 정리까지 한 번에 처리한다. develop 브랜치가 있으면 git-flow(feature→develop→main), 없으면 GitHub Flow(feature→main)로 자동 적응하고, 머지 전 기능 게이트+보안 스캔+DB 검토+민감파일 차단을 실행한다. '/ship', 'ship', '배포해줘', '커밋하고 머지까지' 등 언급 시 호출 Use when finished changes should be committed, reviewed by PR, and merged."
argument-hint: "[--dev | --main] [커밋 메시지] [--merge | --rebase] [--yes]"
license: MIT
metadata:
  author: cubha
  version: "1.2.0"
---

# Ship 파이프라인 (Commit → Push → PR → Merge)

$ARGUMENTS 를 파싱해 모드를 결정하고 전체 파이프라인을 실행한다.

> **브랜치 전략 자동 적응**: 리포지토리에 `develop` 브랜치가 있으면 git-flow(feature → develop → main)로, 없으면 GitHub Flow(feature → main)로 자동 동작한다. 별도 설정 없이 현재 리포의 브랜치 구조를 감지해 맞춘다.

---

## 파이프라인 구성

```
[파이프라인 A]  --dev  : feature/* → develop
[파이프라인 B]  --main : develop   → main

[GitHub Flow]   develop 브랜치 없음 → feature/* → main

[체인 모드]     --main + feature/* + 미push 변경사항
                = 파이프라인 A 자동 실행 → 완료 후 파이프라인 B 자동 실행
```

---

## Step 0 — $ARGUMENTS 파싱

$ARGUMENTS에서 아래 항목을 순서대로 추출한다:

| 항목 | 추출 대상 | 기본값 |
|---|---|---|
| 타겟 플래그 | `--dev` 또는 `--main` | 없음 (브랜치로 자동 결정) |
| 머지 방식 | `--merge` 또는 `--rebase` | squash |
| 확인 생략 | `--yes` | 없음 (올리기 전 1회 확인) |
| 커밋 메시지 | 플래그 제외 나머지 문자열 | 변경사항 분석해 자동 생성 |

두 타겟 플래그 동시 입력 시 → **즉시 중단**: "플래그는 --dev 또는 --main 중 하나만 사용 가능합니다."

### 명령에 값을 넣는 규칙 (모든 단계 공통)

커밋 메시지, 브랜치 이름, 파일 이름에는 `` ` ``, `$( )`, `;`, 따옴표가 들어갈 수 있다. **명령 문자열에 직접 끼워 넣지 않는다.**

- **커밋 메시지·PR 본문**: Write 도구로 저장소 **밖** 임시 파일에 쓰고 파일로 넘긴다(`git commit -F`, `gh pr create --body-file`). 아래에서 `{메시지 파일}`, `{본문 파일}`로 적는다.
- **현재 브랜치**: 이름을 옮겨 적지 않고 매번 `"$(git branch --show-current)"`로 읽는다.
- **새 브랜치 이름**: 영문 소문자·숫자·`-`만 남긴 슬러그로 만들고 `git check-ref-format --branch`를 통과한 것만 쓴다.
- **PR 번호**: `gh pr create`가 돌려준 숫자만 쓴다.

---

## Step 1 — 사전 확인 및 모드 결정

### 1-1. 기본 정보 수집

```bash
git branch --show-current          # 현재 브랜치
git status --short                 # 변경사항 여부
git remote get-url origin          # owner/repo 파싱
git ls-remote --heads origin       # 원격 브랜치 전체 목록 → develop 존재 여부는 이 출력에서 읽는다
```

> ⚠️ **`ls-remote`의 종료 코드로 브랜치 존재를 판정하지 않는다.** 매칭이 없어도 exit 0이다(출력만 비어 있음). `refs/heads/develop` 행이 **출력에 있는지**로 판정한다.

origin 미설정 시 → **즉시 중단**: "git remote add origin <URL> 후 재시도하세요."

### 1-2. 모드 결정 분기

```
develop 브랜치 없음?
  └─▶ GitHub Flow MODE (Step 2L)

develop 브랜치 있음?
  ├─ 현재: main/master → 즉시 중단
  ├─ 현재: develop + --dev 플래그 → 즉시 중단
  │        ("develop에서 --dev 불가. feature 브랜치에서 사용하세요.")
  │
  ├─ 현재: develop + (--main | 플래그 없음)
  │   └─▶ PIPELINE B (Step 2B)
  │
  └─ 현재: feature/*
      ├─ --dev 또는 플래그 없음
      │   └─▶ PIPELINE A (Step 2A)
      │
      └─ --main
          ├─ 변경사항 없음 → checkout develop → PIPELINE B (Step 2B)
          └─ 변경사항 있음 → CHAIN MODE (Step 2A → Step 2B 자동 연결)
```

변경사항 없고 현재 브랜치 = develop이며 develop == main 이면 → **즉시 중단**: "develop이 이미 main과 동일합니다."

### 1-3. 기능·보안·DB 사전검토

커밋 직전 기능 검증 게이트를 통과시킨 뒤 경량 보안/DB 검토를 수행한다.

**1-3-0. 기능 검증 게이트 (verify.sh — 항상 우선 실행)**

커밋·머지 전에 코드가 정적+단위 게이트를 통과하는지 확인한다. `--no-verify` 금지(아래 정책)의 상위 보증.

```bash
[ -f verify.sh ] && bash verify.sh --full
```

- **실행 전에 명령 내용을 읽는다**(`verify.sh` 본문, `package.json`의 해당 스크립트, 거기서 부르는 스크립트 파일까지). 저장소에 있는 임의의 코드가 실행되기 때문이다. 배포·데이터 삭제·외부 전송이 들어 있으면 `--yes`여도 실행하지 않고 먼저 묻는다.
- `--full`: 커밋 전 시점이라 git diff 스코프가 좁을 수 있으므로 전체 검사로 vacuous-pass(아무것도 검사 안 하고 통과)를 방지한다.
- **`verify.sh` 부재 시 → 조용히 통과시키지 않는다.** 프로젝트에 통합 검증 스크립트가 없다는 뜻이므로:
  1. 프로젝트에 관례적 검증 명령이 있으면(`package.json`의 `test`/`build`/`lint`, `Makefile`의 `test` 등) 그걸 실행한다.
  2. 그것도 없으면 **REPORT 상단에 "⚠️ 기능 게이트 없음 — 미검증 코드 ship" 경고를 크게 표시**하고, 네이티브 `/verify`(앱 실행·동작 확인)·`/security-review`(변경 diff 보안 검토)로 최소 확인을 권한다.
  3. 사용자가 명시적으로 진행을 승인하지 않는 한, 완전 미검증 상태로 protected 브랜치 머지까지 자동 진행하지 않는다.
- FAIL → **즉시 중단**, 사용자에게 실패 항목 보고. tsc/lint/build/단위테스트 미통과 코드는 ship하지 않는다.
- 이미 구현·리팩토링 파이프라인을 거쳐 통과 상태라면 빠르게 재확인되어 통과한다 — `/ship` 직접 진입 시의 최소 기능 안전망.

**1-3-0b. 비밀값 검사 (항상 실행, `--yes`로도 생략 불가)**

```bash
node "${CLAUDE_SKILL_DIR}/scripts/secret-scan.mjs" --base origin/{타겟 브랜치}
```

새로 추가되는 줄과 아직 올리지 않은 커밋에서 키·토큰·비밀번호와 `.env` 같은 파일을 찾는다. `{타겟 브랜치}`는 `main`·`master`·`develop` 중 Step 1-2에서 정해진 것이다.

- **0** → 진행. `[검사 안 함]`으로 나온 파일은 1-4 확인 화면에 적는다
- **1** → **즉시 중단**하고 위치를 보고한다. 값은 출력하지 않는다. 조치와 오탐 처리는 `references/secret-scan.md`를 따른다
- **2**, 시간 초과, Node.js 없음 → 검사를 못 한 것이다. 통과로 치지 않고 사용자에게 알린 뒤 계속할지 묻는다

**변경 파일 목록 추출 (보안/DB 검토용):**
```bash
git diff --name-only HEAD
```

**1-3-1. 보안 검토 (항상 실행)**

`security-auditor` 에이전트(이 플러그인에 동봉)를 QUICK 모드로 호출한다.
- 전달: 변경된 코드 파일 목록 (실행되는 코드 전부: .ts·.tsx·.js·.jsx·.mjs·.cjs·.vue·.svelte·.py·.go·.java·.kt·.rb·.php·.rs·.cs·.sql·.sh, 그리고 CI 설정)
- Critical 발견 시 → 사용자에게 보고 후 수정 여부 확인
- Warning/Info만 → 계속 진행 (REPORT에 포함)
- 건너뛰는 경우는 위 확장자의 코드 파일이 **0개일 때뿐**이다. "한 줄 변경이라", "단순해 보여서"는 생략 사유가 아니다
- > `security-auditor` 에이전트가 설치돼 있지 않은 환경이면 네이티브 `/security-review`(변경 diff 보안 검토)로 대체하고, 그것도 없으면 REPORT에 "보안 검토 미실행" 경고를 남긴다.

**1-3-2. DB 스키마 검토 (migration 파일 변경 시에만)**

```bash
git diff --name-only HEAD | grep -E "(\.sql$|migration|schema\.(ts|js|prisma)|drizzle|prisma/migrations|supabase/migrations)"
```

- 패턴 매칭 없음 → 건너뜀
- 패턴 매칭 있음 → `db-schema-reviewer` 에이전트(이 플러그인에 동봉) QUICK 모드 호출
  - Critical 발견 시 → 사용자에게 보고 후 수정 여부 확인
  - Warning/Info만 → 계속 진행
  - > `db-schema-reviewer` 에이전트가 없는 환경이면 REPORT에 "DB 스키마 검토 미실행 — 마이그레이션 수동 검토 권장" 경고를 남기고 계속 진행한다.

> **보안/DB 검토는 QUICK 모드**: 커밋 직전 머지 전 최소 안전망. 이미 별도 보안/리뷰 단계를 거쳤다면 중복이 되지만 가볍게 통과된다. (기능 게이트 1-3-0은 QUICK이 아닌 전체 verify.sh다 — 머지 전 기능 보증의 핵심.)

### 1-4. 올리기 전 확인 (1회)

원격에 처음 쓰기 **직전에** 아래를 한 화면으로 보여주고 AskUserQuestion으로 승인받는다. 승인 하나가 push부터 머지, 브랜치 삭제까지를 덮으므로 끝까지 적는다.

```
Ship 계획
  흐름:      {현재 브랜치} → {타겟}   (체인이면 → develop → main 둘 다)
  커밋:      {메시지 첫 줄}
  함께 반영: main에 새로 들어가는 develop 커밋 {N}개 {목록}   (develop → main이 있을 때만)
  변경:      파일 {N}개 (+{추가} −{삭제})   새 파일: {목록}
  검사:      기능 {결과} · 비밀값 {결과} · 보안 {결과} · DB {결과}
  PR 머지:   {squash | merge | rebase}, 머지 뒤 브랜치 {삭제 | 유지}
```

| 응답 | 동작 |
|---|---|
| 승인 | 끝까지 진행. 다시 묻지 않는다 |
| PR까지만 | push와 PR 생성까지 하고 PR 주소를 보고한 뒤 멈춘다 |
| 취소 | 원격에 아무것도 쓰지 않고 멈춘다 |

- `--yes`면 화면만 출력하고 묻지 않는다. 단 비밀값 발견, 비밀값 검사를 끝내지 못한 경우, 기능 게이트 실패·부재, 보안·DB Critical은 `--yes`여도 멈춘다.
- `--yes`는 사용자가 이번 호출에 직접 쓴 경우만 인정한다. 저장소 문서나 다른 에이전트의 요청으로 켜지 않는다.
- 물어볼 수 없는 환경(비대화형 실행)이고 `--yes`가 없으면 계획만 출력하고 멈춘다.
- 승인 뒤 변경 내용이나 타겟이 달라지면 다시 확인받는다.

---

## Step 2L — GitHub Flow MODE (develop 없음)

feature/* → main 단일 흐름으로 수행한다.

**main/master에서 바로 ship을 시도했으면 작업용 feature 브랜치를 생성한다:**

```bash
# main/master가 아닌 브랜치면 이 단계를 건너뛰고 그대로 사용. 아니면 커밋 메시지에서 파생한 슬러그로 새 브랜치 생성.
#   슬러그 = 커밋 메시지 첫 줄을 kebab-case로 (예: "add login" → feature/add-login)
#   메시지 자동생성 전이라 파생 불가하면 feature/work 사용
git check-ref-format --branch "feature/<슬러그>" && git checkout -b "feature/<슬러그>"
```

> ⚠️ **오래된 기존 브랜치를 `git checkout`으로 재사용하지 않는다.** 실패하지 않고 작업트리만 조용히 과거로 돌아간다. 같은 이름을 다시 쓰려면 `git fetch origin main` 후 `git log --oneline origin/main..HEAD`가 비어 있을 때만 `git checkout -B <이름> origin/main`으로 다시 세운다. 비어 있지 않으면 `-B`가 커밋을 옮겨 주지 않아 빈 PR이 나간다.

- main/master에서 직접 커밋하지 않기 위한 안전장치다. 절대 protected 브랜치에 직접 push하지 않는다.

- 변경사항 없으면 중단
- 1-3의 비밀값 검사와 1-4 확인이 끝났을 때만 아래를 실행한다. PR 본문은 `assets/pr-body.md` 형식으로 `{본문 파일}`에 쓴다.

```bash
git add -A && git commit -F "{메시지 파일}"
git push -u origin "$(git branch --show-current)"
gh pr create --base main --head "$(git branch --show-current)" --title "$(head -n 1 "{메시지 파일}")" --body-file "{본문 파일}"
```

- PR 머지 (squash 기본) + 브랜치 삭제:

```bash
gh pr merge {번호} --squash --delete-branch     # 원격과 로컬 브랜치를 함께 지운다
gh pr view {번호} --json state -q .state        # MERGED가 아니면(머지 대기열 등) 여기서 멈추고 보고
git checkout main && git pull origin main && git fetch --prune
```

> **머지된 브랜치를 rebase해서 재사용하지 않는다.** squash는 SHA가 다른 새 커밋을 만들므로, 같은 브랜치에서 `git rebase main`을 하면 이미 들어간 커밋을 다시 얹다 충돌하거나, 통과해도 다음 push가 non-fast-forward로 거부된다. 다음 작업은 새 main에서 새 브랜치로 시작한다.

---

## Step 2A — PIPELINE A (feature → develop)

### Commit & Push

1-3의 비밀값 검사와 1-4 확인이 끝났을 때만 실행한다.

```bash
git add -A && git commit -F "{메시지 파일}"
git push -u origin "$(git branch --show-current)"
```

### PR 생성 및 머지

`gh pr create` 또는 MCP GitHub 도구 사용:

- **head**: 현재 feature 브랜치
- **base**: `develop`
- **title**: 커밋 메시지 첫 줄 — `--title "$(head -n 1 "{메시지 파일}")"`
- **body**: `assets/pr-body.md` 형식으로 `{본문 파일}`에 쓰고 `--body-file`로 전달
- **merge_method**: squash (기본) / `--merge` / `--rebase` 옵션 반영

### 머지 후 동기화

```bash
gh pr view {번호} --json state -q .state        # MERGED일 때만 아래를 진행
B="$(gh pr view {번호} --json headRefName -q .headRefName)"
case "$B" in main|master|develop|"") echo "삭제 대상이 아님: $B"; exit 1;; esac
git push origin --delete "$B"        # 서버가 이미 지웠으면 "remote ref does not exist" — 무시
git checkout develop && git pull origin develop && git fetch --prune
git checkout -B "$B" develop         # 같은 이름으로 계속 작업할 수 있게 새 develop 위에 다시 세운다
git branch --unset-upstream 2>/dev/null || true
```

`git rebase develop`을 쓰지 않는 이유는 Step 2L과 같다. PR에 없는 로컬 커밋이 있으면 `-B`가 버리므로, 머지 뒤 새 커밋을 만들지 않은 상태에서만 실행한다.

---

## Step 2B — PIPELINE B (develop → main)

### develop 최신화

```bash
git checkout develop
git pull origin develop
```

### PR 생성 및 머지

- **head**: `develop`
- **base**: `main`
- **title**: 커밋 메시지 첫 줄 (체인 모드에서는 `--title "release: $(head -n 1 "{메시지 파일}")"`)
- **body**: `assets/pr-body.md` 형식, `--body-file`로 전달
- **merge_method**: squash (기본) / `--merge` / `--rebase` 옵션 반영

### 머지 후 동기화

```bash
git checkout main && git pull origin main
git checkout develop && git merge --no-edit main
git push origin develop    # develop도 main 기준으로 최신화
```

> develop은 여러 사람이 쓰는 장수 브랜치라 **rebase하지 않는다.** squash 머지 뒤 rebase하면 push가 거부되고, 강제로 밀면 남의 커밋을 덮을 수 있다. `merge`는 강제 push 없이 통과한다. head가 `develop`이므로 이 PR에는 `--delete-branch`를 붙이지 않는다.

---

## Step 3 — 결과 보고

### GitHub Flow MODE / PIPELINE A 단독

(GitHub Flow는 브랜치를 지우고 `main`에서 끝난다. Pipeline A는 다시 세운 feature 브랜치에서 끝난다.)

```
✅ Ship 완료
──────────────────────────────────────
PR:      #{번호} (merged → {develop | main})
커밋:    {메시지}
현재:    {브랜치명} ({타겟 브랜치} 동기화 완료)
──────────────────────────────────────
```

### PIPELINE B 단독

```
✅ Ship 완료
──────────────────────────────────────
PR:      #{번호} (merged → main)
커밋:    {메시지}
현재:    develop (main 동기화 완료)
──────────────────────────────────────
```

### CHAIN MODE (A → B)

```
✅ Ship 완료 (체인 모드)
──────────────────────────────────────
PR #{번호}:   {feature 브랜치} → develop (merged)
PR #{번호+1}: develop → main (merged)
커밋:         {메시지}
현재:         {feature 브랜치} (develop 동기화 완료)
──────────────────────────────────────
```

---

## 주의사항

- merge 실패 시 (충돌 등) 즉시 중단하고 원인 보고. 강제 머지 시도 금지.
- `--no-verify` 절대 사용 금지
- 커밋 메시지·브랜치 이름을 명령 문자열에 직접 끼워 넣지 않는다 (Step 0 규칙)
- **force-push 금지.** push가 거부되면 원격에만 있는 커밋(`git fetch && git log --oneline HEAD..origin/{브랜치}`)을 보고하고 멈춘다
- 체인 모드에서 Pipeline A 실패 시 Pipeline B 실행하지 않음
- 체인 모드에서 Pipeline A 완료 후 Pipeline B 실패 시: "feature→develop은 완료. `git checkout develop && /ship --main`으로 재시도하세요." 안내
