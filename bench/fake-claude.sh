#!/usr/bin/env bash
# Test double for `claude -p`, used with `bun bench run --claude-bin bench/fake-claude.sh`.
# It reads the task, edits the repo, posts canned api_request events to the collector and
# prints a canned -p JSON whose modelUsage matches them. A copy with sections after the
# final `exit 0`, each a line `__PATCH__ <task id>` and a patch, applies its task's patch
# instead of the edit, so grading can resolve. Under equip run (arm D) there is no bench.task, so
# the first section's patch is used, applied by the first process only. Its -p result is the run
# marker when the appended prompt names one (bench marker), in 1 turn, else "fake" in 3.
set -euo pipefail
cat >/dev/null
model=unknown
appended=/dev/null
while (($#)); do
	[[ $1 == --model ]] && model=$2
	[[ $1 == --append-system-prompt-file ]] && appended=$2
	shift
done
answer=$(sed -n 's/^When asked for the run marker, answer with exactly: //p' "$appended")
turns=3
[[ -n $answer ]] && turns=1
task=$(tr , '\n' <<<"$OTEL_RESOURCE_ATTRIBUTES" | sed -n 's/^bench\.task=//p')
[[ -n $task ]] || task=$(sed -n 's/^__PATCH__ //p' "$0" | head -n 1)
patch=$(awk -v t="__PATCH__ $task" '$0 == t { on = 1; next } /^__PATCH__ / { on = 0 } on' "$0")
if [[ -n $patch ]]; then
	if printf '%s\n' "$patch" | git apply --check 2>/dev/null; then
		printf '%s\n' "$patch" | git apply
	fi
else
	echo "touched by fake-claude" >FAKE_CLAUDE.md
fi
session=$(cat /proc/sys/kernel/random/uuid)

resource=""
IFS=, read -ra pairs <<<"$OTEL_RESOURCE_ATTRIBUTES"
for p in "${pairs[@]}"; do
	resource+="{\"key\":\"${p%%=*}\",\"value\":{\"stringValue\":\"${p#*=}\"}},"
done
event() { # query_source input output cache_read cache_creation
	printf '{"body":{"stringValue":"claude_code.api_request"},"attributes":[{"key":"event.name","value":{"stringValue":"api_request"}},{"key":"session.id","value":{"stringValue":"%s"}},{"key":"model","value":{"stringValue":"%s"}},{"key":"query_source","value":{"stringValue":"%s"}},{"key":"input_tokens","value":{"intValue":"%s"}},{"key":"output_tokens","value":{"intValue":"%s"}},{"key":"cache_read_tokens","value":{"intValue":"%s"}},{"key":"cache_creation_tokens","value":{"intValue":"%s"}}]}' \
		"$session" "$model" "$@"
}
curl -sS --fail -o /dev/null -X POST -H 'Content-Type: application/json' \
	"$OTEL_EXPORTER_OTLP_ENDPOINT/v1/logs" \
	-d "{\"resourceLogs\":[{\"resource\":{\"attributes\":[${resource%,}]},\"scopeLogs\":[{\"logRecords\":[$(event sdk 1200 300 5000 800),$(event sdk 100 50 0 0),$(event auto_mode 999 999 999 999)]}]}]}"

# The two sdk events' list price on this model (bench/cost.ts), as real claude would report it.
case $model in
claude-haiku-5-5) cost=0.000455 ;;
claude-opus-5-5) cost=0.0172 ;;
claude-fable-5-2) cost=0.0334 ;;
*) cost=0.0086 ;;
esac
printf '{"type":"result","subtype":"success","is_error":false,"num_turns":%s,"result":"%s","session_id":"%s","total_cost_usd":%s,"modelUsage":{"%s":{"inputTokens":1300,"outputTokens":350,"cacheReadInputTokens":5000,"cacheCreationInputTokens":800,"costUSD":%s}}}\n' \
	"$turns" "${answer:-fake}" "$session" "$cost" "$model" "$cost"
exit 0
