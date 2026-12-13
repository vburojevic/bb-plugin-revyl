#!/bin/sh
# Interleaved A/B: bench/ab.sh <base-tree> <change-tree> <runs> <out-dir>
set -eu
BASE=$1; CHANGE=$2; RUNS=$3; OUT=$4
HERE=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$OUT"; : > "$OUT/base.jsonl"; : > "$OUT/change.jsonl"
i=0
while [ $i -lt "$RUNS" ]; do
  for side in base change; do
    if [ $side = base ]; then ROOT=$BASE; else ROOT=$CHANGE; fi
    (cd "$HERE" && BENCH_ROOT=$ROOT BENCH_OUT="$OUT/$side.jsonl" npx vitest run --config bench/vitest.config.ts bench/handlers.bench.ts >/dev/null 2>&1) || echo "run $i $side failed"
  done
  i=$((i+1))
done
python3 - "$OUT" <<'PY'
import json,sys,statistics as st
out=sys.argv[1]
rows={s:[json.loads(l) for l in open(f"{out}/{s}.jsonl")] for s in ("base","change")}
for k in ("invocations","sdkCalls","threadRunsSdkCalls","kvGetsPerTick","tickUs","isOnNs","workloadMs"):
  if not all(k in r for r in rows["base"]+rows["change"]): continue
  b=[r[k] for r in rows["base"]]; c=[r[k] for r in rows["change"]]
  mb,mc=st.median(b),st.median(c)
  pct=(mc-mb)/mb*100 if mb else float('nan')
  print(f"{k:14} base {mb:10.2f} [{min(b):.2f}..{max(b):.2f}]  change {mc:10.2f} [{min(c):.2f}..{max(c):.2f}]  n={len(b)}/{len(c)}  {pct:+.1f}%")
PY
