#!/usr/bin/env bash
# claude-skills marketplace 구조 검증
# 1) 모든 JSON 유효성  2) marketplace.json source 경로 실존  3) 하네스 결합잔재 스캔
set -u
cd "$(dirname "$0")"
FAIL=0

# --- 1. JSON 유효성 ---
for f in .claude-plugin/marketplace.json plugins/*/.claude-plugin/plugin.json plugins/*/.mcp.json; do
  [ -f "$f" ] || continue
  if ! python3 -c "import json,sys; json.load(open(sys.argv[1]))" "$f" 2>/dev/null; then
    echo "FAIL [json] $f"
    FAIL=1
  fi
done

# --- 2. marketplace.json 의 source 경로 실존 + plugin.json name 일치 ---
python3 - <<'EOF' || FAIL=1
import json, os, sys
ok = True
mk = json.load(open('.claude-plugin/marketplace.json'))
for p in mk['plugins']:
    src = p['source']
    if not os.path.isdir(src):
        # Phase B 진행 중엔 미이식 plugin이 있을 수 있음 → WARN
        print(f"WARN [source-missing] {p['name']} → {src}")
        continue
    pj = os.path.join(src, '.claude-plugin', 'plugin.json')
    if not os.path.isfile(pj):
        print(f"FAIL [no-plugin-json] {src}"); ok = False; continue
    name = json.load(open(pj))['name']
    if name != p['name']:
        print(f"FAIL [name-mismatch] marketplace={p['name']} plugin.json={name}"); ok = False
sys.exit(0 if ok else 1)
EOF

# --- 3. 하네스 결합잔재 스캔 (plugins/ 내부만) ---
PATTERNS=(
  'HARNESS-AUDIT' 'F-NEW-[0-9]' 'gbc spec' '\.claude/skills/gate'
  '~/\.claude/sandbox' '~/\.claude/metrics' '~/\.claude/bin'
  'scope-critic-catches' 'feedback_[a-z_]*\.md' 'project_[a-z_0-9-]*\.md' 'reference_[a-z_]*\.md'
  '/sh-dev-loop' '/harness-report' '/phase-guide' '/gen-verify' '/update-readme'
)
if [ -d plugins ] && [ -n "$(ls -A plugins 2>/dev/null)" ]; then
  for pat in "${PATTERNS[@]}"; do
    hits=$(grep -rEln "$pat" plugins/ 2>/dev/null)
    if [ -n "$hits" ]; then
      echo "FAIL [coupling:$pat]"
      echo "$hits" | sed 's/^/  /'
      FAIL=1
    fi
  done
fi

if [ "$FAIL" -eq 0 ]; then
  echo "PASS — JSON·source·결합잔재 검증 통과"
else
  echo "== verify FAILED =="
fi
exit $FAIL
