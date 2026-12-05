# Latency microbenchmark (not the formal protocol)

This directory measures the **in-process** cost of the negative-ledger policy's
`preExecute`, `postExecute`, and `fs/observed` paths. It is not a model
experiment and is not part of [`../PROTOCOL.md`](../PROTOCOL.md): no model is
called, no network is used, and the script does not change plugin behavior.

```sh
node benchmark/latency/run.ts \
  --stores sqlite,jsonl \
  --sizes 0,100,1000,10000 \
  --samples 1000 \
  --warmup 200 \
  --repeat 2
```

Each measured path is timed with `process.hrtime.bigint()` after a warmup run on
a separate copy of a seeded ledger. The measured copy starts at the exact scale;
no warmup writes land on it. Read paths use a target fact in addition to `S`
unrelated seed facts; write paths use the steady-state repeat path. The first
record is measured separately because every sample grows the ledger.

Run the exact matrix with `benchmark/latency/run-matrix.sh` (single process,
N=1000). `memory-check.ts` guards the SQLite RSS regression that previously
forced pre-fix 10k invalidation to be split into chunks:

```sh
node --expose-gc benchmark/latency/memory-check.ts
```

Raw results are written under `results/` (gitignored) with every per-cell
sample and percentile. The summarized machine/method table lives in the top
level README and `RETRY-CONTRACT.md` once the numbers are reviewed.
