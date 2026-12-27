# Phase 4: VERIFY — 통합 검증 (상세)

## 4-1. 통합 브랜치에 합치기

원래 브랜치에 바로 합치지 않는다. Task 전체에서 통합 브랜치 하나를 쓰고, 원래 브랜치 반영은 4-4에서 승인받은 뒤에 한다.

```bash
# 첫 그룹에서 한 번만: 원래 브랜치 이름을 파일에 기록하고 통합 브랜치를 만든다
git branch --show-current > "$(git rev-parse --git-dir)/team-dev-base"
git switch -c "team-dev/{task-slug}"

# 각 작업 공간 브랜치를 순서대로 합친다
git merge --no-edit "{worktree-branch-1}"
git merge --no-edit "{worktree-branch-2}"
```

- 첫 그룹을 시작할 때 현재 브랜치가 이미 `team-dev/`로 시작하면 이전 작업이 남은 것이다. 새로 기록하지 말고 멈추고 묻는다.
- 시작 전에 `git status --short`가 비어 있어야 한다. 비어 있지 않으면 사용자의 작업이므로 멈추고 묻는다.
- `{task-slug}`는 영문 소문자·숫자·`-`만 쓴다.
- 브랜치 이름에는 `$(...)`도 들어갈 수 있어 명령에 직접 옮겨 적으면 실행될 수 있다. 원래 브랜치는 항상 기록 파일에서 `BASE`로 읽는다. 작업 공간 브랜치 이름에 영문·숫자·`.` `_` `/` `-` 외의 글자가 있으면 합치지 말고 멈춘다.
- 기록 파일이 비어 있으면(브랜치가 아닌 커밋을 체크아웃한 상태) 멈추고 묻는다.

> merge 충돌 발생 시:
> 1. 충돌 파일 확인 (`git diff --name-only --diff-filter=U`)
> 2. 충돌 내용 분석
> 3. 양쪽 의도가 분명하면 병합하고 **해결한 부분의 diff를 4-3 보고에 싣는다**
> 4. 자동 해결 불가 → 사용자에게 충돌 파일과 양쪽 코드를 보여주고 판단 요청

## 4-2. 통합 검증

1-6에서 승인된 검증 명령이 있으면 통합 후 실행한다. 팀원 변경으로 검증 때 실행되는 코드가 바뀌었으면 다시 승인받는다. 대상은 `verify.sh`·`package.json`, 거기서 부르는 스크립트, Makefile, 테스트·빌드 설정(`jest.config.*`, `vitest.config.*`, `conftest.py` 등)이다. 목록은 `BASE="$(cat "$(git rev-parse --git-dir)/team-dev-base")"; git diff --name-only "$BASE"`로 확인한다:

```bash
bash verify.sh      # 또는 npm test / npm run build / pytest 등 프로젝트 검증 수단
```

- 검증 수단이 **없으면** 이 단계를 생략하고 Phase 5로 진행한다 (통합 merge 성공만 확인).
- **PASS** → Phase 5로
- **FAIL** → 실패 원인 분석:
  - 타입 충돌 → 팀 리더가 직접 수정
  - import 오류 → 팀 리더가 직접 수정
  - 로직 충돌 → 사용자에게 보고
- 수정 후 검증 재실행 (최대 3회)
- 3회 초과 실패 → 사용자에게 현재 상태 보고

## 4-3. 그룹 완료 보고

```
✅ 그룹 {N} 완료 ({n}개 SubTask)
══════════════════════════════════
SubTask 결과:
  ✅ SubTask {N}-1: {설명}
  ✅ SubTask {N}-2: {설명}
  ❌ SubTask {N}-3: {설명} → 팀 리더 직접 수정 완료

통합 검증: [스크립트명] ✅ PASS / — (검증 스크립트 없음)
수정 파일 (통합): {파일 목록}
══════════════════════════════════
```

보고에 `git diff --stat "$BASE"...HEAD`(`BASE`는 4-2처럼 같은 명령 안에서 읽는다), 할당 범위를 벗어난 파일 수정, 자동으로 해결한 충돌을 함께 적는다. `--auto`는 다음 그룹으로 넘어갈 뿐이며 원래 브랜치에는 반영하지 않는다.

## 4-4. 원래 브랜치 반영 (모든 그룹 완료 후 1회)

1. 전체 diff 요약, 검증 결과, 미해결 항목을 보여주고 승인을 요청한다. **`--auto`여도 생략하지 않는다.**
2. 승인되면 반영한다: `BASE="$(cat "$(git rev-parse --git-dir)/team-dev-base")"; git switch "$BASE" && git merge --no-ff --no-edit "team-dev/{task-slug}"`
3. 거절되면 통합 브랜치는 지우지 않고 이름을 알려준 뒤, 같은 방법으로 `BASE`를 읽어 `git switch "$BASE"`로 원래 브랜치에 돌아온다.
