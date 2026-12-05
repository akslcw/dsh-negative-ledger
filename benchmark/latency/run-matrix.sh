#!/usr/bin/env bash
# Full latency matrix used for the post-fix numbers.
#
# Single process, N=1000, warmup=200, two runs. The pre-fix SQLite 10k
# invalidation cell needed chunking because queryFacts() grew native memory;
# that is fixed and guarded by memory-check.ts.
set -euo pipefail
cd "$(dirname "$0")/../.."
OUT=benchmark/latency/results
mkdir -p "$OUT"

node --expose-gc benchmark/latency/run.ts \
  --stores sqlite,jsonl --sizes 0,100,1000,10000 \
  --samples 1000 --warmup 200 --repeat 2 --first-record-samples 200 \
  --out "$OUT/post-fix-full.json"

node benchmark/latency/summarize.ts \
  --inputs "$OUT/post-fix-full.json" \
  --out "$OUT/post-fix-summary.json"
