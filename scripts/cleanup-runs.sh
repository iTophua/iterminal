#!/bin/bash
# 清理旧的 Actions 运行记录：每个 workflow 只保留最近 KEEP 次已完成的运行，其余删除。
# 由 CI / Build and Release 的收尾 job 调用。不单独做成 workflow：
# 那样每清理一次就会多出一条它自己的运行记录。
#
# 用法（CI 里）：KEEP=1 bash scripts/cleanup-runs.sh
# 本地预览：DRY_RUN=1 bash scripts/cleanup-runs.sh（需要 gh 已登录，只打印不删除）
#
# 清理失败不影响主流程：fork 的 PR 拿到的 GITHUB_TOKEN 只读，删不掉是正常的。
set -uo pipefail

KEEP="${KEEP:-1}"
REPO="${GITHUB_REPOSITORY:-$(gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null)}"
[ -n "$REPO" ] || { echo "拿不到仓库名" >&2; exit 1; }

for wf_id in $(gh api "repos/$REPO/actions/workflows" --jq '.workflows[].id'); do
  # 运行记录默认按创建时间倒序；正在运行的不算，跳过前 KEEP 条，其余删除
  gh api "repos/$REPO/actions/workflows/$wf_id/runs?per_page=100" \
    --jq '.workflow_runs[] | select(.status == "completed") | .id' \
    | tail -n +"$((KEEP + 1))" \
    | while read -r run_id; do
        echo "删除 $wf_id 的运行记录 $run_id"
        [ -n "${DRY_RUN:-}" ] && continue
        gh api -X DELETE "repos/$REPO/actions/runs/$run_id" >/dev/null || true
      done
done
