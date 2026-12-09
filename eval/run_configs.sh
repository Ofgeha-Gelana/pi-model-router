#!/usr/bin/env bash
# Run configurations A, B and Best on a list of SWE-rebench task ids through Harbor.
#
#   eval/run_configs.sh heldout  HELDOUT.md   # the shared held-out ids -> runs/heldout/
#   eval/run_configs.sh tuning   eval/tuning_ids.txt   # your tuning ids -> runs/tuning/
#
# Needs: Docker (>= 4 GB memory), harbor==0.28.0, OPENROUTER_API_KEY in the environment.
# Pi itself runs only inside Harbor's task containers, never on this machine.
set -euo pipefail

SPLIT="${1:?split name: heldout|tuning}"
IDS_FILE="${2:?file with task ids, one per line (lines starting with # ignored)}"
DATASET="${DATASET:-swe-rebench}"           # check `harbor datasets list` for the exact name@version
PI_VERSION="1.8.0"
ENGINE="${ROUTER_ENGINE:-rules}"            # the engine named as "best"
# Free tier: 20 requests/min, 1000/day only after buying $10 of credits (else 50/day).
# Keep one trial at a time so the three configs do not starve each other.
CONCURRENCY="${CONCURRENCY:-1}"

A_MODEL="openrouter/nvidia/nemotron-3-ultra-550b-a55b:free"   # strongest in pool, default effort
B_MODEL="openrouter/google/gemma-4-26b-a4b-it:free"            # cheapest in pool (list price)
BEST_MODEL="openrouter/copperline/auto"            # virtual model registered by the plugin

: "${OPENROUTER_API_KEY:?set OPENROUTER_API_KEY}"
cd "$(dirname "$0")/.."

TASK_ARGS=()
while read -r id; do
  [[ -z "$id" || "$id" == \#* ]] && continue
  TASK_ARGS+=(-i "$id")
done < <(grep -oE '^[[:space:]]*[-*]?[[:space:]]*`?[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+`?' "$IDS_FILE" | sed -E 's/^[[:space:]]*[-*]?[[:space:]]*//; s/`//g')
echo "tasks: $(( ${#TASK_ARGS[@]} / 2 ))"

COMMON=(-d "$DATASET" -n "$CONCURRENCY" "${TASK_ARGS[@]}" --ak "version=$PI_VERSION" --ae "OPENROUTER_API_KEY=$OPENROUTER_API_KEY")

run() {  # name, harbor agent args...
  local name="$1"; shift
  local out="runs/$SPLIT/$name"
  mkdir -p "$out"
  harbor --version > "$out/harbor_version.txt" 2>&1 || true
  harbor run "${COMMON[@]}" -o "runs/$SPLIT" --job-name "$name" "$@" 2>&1 | tee "$out/harbor.log"
}

run A    -a pi -m "$A_MODEL"
run B    -a pi -m "$B_MODEL"
run Best -a eval.harbor.routed_pi:RoutedPi -m "$BEST_MODEL" --ae "ROUTER_ENGINE=$ENGINE"
