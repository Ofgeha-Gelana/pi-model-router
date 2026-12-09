#!/usr/bin/env python3
"""Compute every RESULTS.md figure from committed run files. Nothing is typed by hand.

    python3 eval/analyze.py runs/heldout --heldout HELDOUT.md > eval/out/heldout_summary.md

Inputs per trial (Harbor 0.28.0 layout):
  <job>/<trial>/result.json                       task_name, verifier_result.rewards, timings
  <job>/<trial>/agent/pi/sessions/*.jsonl         Pi session: every assistant message's usage,
                                                  cost, model and durationMs (per-call latency)
  <job>/<trial>/agent/pi/router-traces/*.jsonl    router decisions (Best only)

Cost: free OpenRouter models bill $0, so the headline cost is "at list price": every
call's reported tokens re-priced at its paid twin's list price (policy/reference-prices.json).
What was actually billed (Pi's recorded cost) is reported alongside. Sub-task usage
is read from tool-result usage in the session, the same place Harbor counts it.
"""

from __future__ import annotations

import argparse
import json
import re
import statistics
import sys
from datetime import datetime
from pathlib import Path

REF_PRICES: dict = {}
M = 1_000_000


def read_jsonl(p: Path):
    with p.open() as f:
        for line in f:
            try:
                yield json.loads(line)
            except json.JSONDecodeError:
                continue


def heldout_ids(path: Path) -> list[str]:
    ids = re.findall(r"[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+", path.read_text())
    return list(dict.fromkeys(ids))


def passed(result: dict) -> bool | None:
    vr = result.get("verifier_result") or {}
    rewards = vr.get("rewards")
    if not rewards:
        return None
    return float(rewards.get("reward", next(iter(rewards.values())))) >= 1.0


def seconds(t: dict | None) -> float | None:
    if not t or not t.get("started_at") or not t.get("finished_at"):
        return None
    a = datetime.fromisoformat(t["started_at"].replace("Z", "+00:00"))
    b = datetime.fromisoformat(t["finished_at"].replace("Z", "+00:00"))
    return (b - a).total_seconds()


def trial_usage(trial: Path) -> dict:
    u = dict(calls=0, input=0, cacheRead=0, cacheWrite=0, output=0, cost=0.0, cost_in_uncached=0.0,
             cost_in_cached=0.0, cost_out=0.0, paid=0.0, latencies=[], models={}, provider_billed=0, switches=0)
    sessions = sorted(trial.glob("agent/pi/sessions/*.jsonl"))
    prev_model = None
    for s in sessions:
        for e in read_jsonl(s):
            if e.get("type") != "message":
                continue
            m = e.get("message") or {}
            us = m.get("usage")
            if not us or m.get("role") not in ("assistant", "toolResult"):
                continue
            c = us.get("cost") or {}
            for k in ("input", "cacheRead", "cacheWrite", "output"):
                u[k] += int(us.get(k) or 0)
            u["paid"] += float(c.get("total") or 0)
            if m.get("role") == "toolResult":
                # delegate_subtask records the child's model in details.model.
                ref = REF_PRICES.get((m.get("details") or {}).get("model", ""))
            else:
                ref = REF_PRICES.get(f"{m.get('provider')}/{m.get('model')}")
            if ref:
                unc = (int(us.get("input") or 0) * ref["input"] + int(us.get("cacheWrite") or 0) * (ref["cacheWrite"] or ref["input"])) / M
                cac = int(us.get("cacheRead") or 0) * (ref["cacheRead"] or ref["input"]) / M
                out = int(us.get("output") or 0) * ref["output"] / M
            else:  # no reference price: use the recorded catalog components
                comp = {k: float(c.get(k) or 0) for k in ("input", "cacheRead", "cacheWrite", "output")}
                unc, cac, out = comp["input"] + comp["cacheWrite"], comp["cacheRead"], comp["output"]
            u["cost_in_uncached"] += unc
            u["cost_in_cached"] += cac
            u["cost_out"] += out
            u["cost"] += unc + cac + out
            if c.get("totalFromProvider"):
                u["provider_billed"] += 1
            if m.get("role") == "assistant":
                u["calls"] += 1
                key = f"{m.get('provider')}/{m.get('model')}"
                u["models"][key] = u["models"].get(key, 0) + 1
                if prev_model and key != prev_model:
                    u["switches"] += 1
                prev_model = key
                if m.get("durationMs"):
                    u["latencies"].append(m["durationMs"] / 1000)
    return u


def router_records(trial: Path) -> list[dict]:
    out = []
    for p in trial.glob("agent/pi/router-traces/decisions.jsonl"):
        out.extend(read_jsonl(p))
    return out


def plugin_loaded(trial: Path) -> bool:
    for p in trial.glob("agent/pi/router-traces/events.jsonl"):
        if any(e.get("kind") == "loaded" for e in read_jsonl(p)):
            return True
    return False


def collect(job: Path, ids: list[str] | None):
    trials = {}
    for rp in job.glob("*/result.json"):
        r = json.loads(rp.read_text())
        name = r.get("task_name", rp.parent.name)
        if ids is not None and not any(name == i or name.endswith(i) or i in name for i in ids):
            continue
        trials[name] = (rp.parent, r)
    return trials


def summarize(job: Path, ids: list[str] | None) -> dict:
    trials = collect(job, ids)
    rows, n_pass = [], 0
    agg = dict(paid=0.0, cost=0.0, inc=0.0, cached=0.0, out=0.0, read=0, total_in=0, latencies=[], wall=[], switches=0, decisions=0,
               model_switch_decisions=0, est_err=[], loaded=0, provider_billed=0, calls=0)
    for name, (tdir, r) in sorted(trials.items()):
        ok = passed(r)
        u = trial_usage(tdir)
        recs = router_records(tdir)
        n_pass += 1 if ok else 0
        agg["paid"] += u["paid"]; agg["cost"] += u["cost"]; agg["inc"] += u["cost_in_uncached"]; agg["cached"] += u["cost_in_cached"]; agg["out"] += u["cost_out"]
        agg["read"] += u["cacheRead"]; agg["total_in"] += u["input"] + u["cacheRead"] + u["cacheWrite"]
        agg["latencies"] += u["latencies"]; agg["switches"] += u["switches"]; agg["calls"] += u["calls"]
        agg["provider_billed"] += u["provider_billed"]
        w = seconds(r.get("agent_execution"))
        if w is not None:
            agg["wall"].append(w)
        agg["decisions"] += len(recs)
        agg["loaded"] += 1 if plugin_loaded(tdir) else 0
        for d in recs:
            if d.get("switched") and d.get("estimate") and d.get("actual") and d["level"] == "call":
                agg["model_switch_decisions"] += 1
                agg["est_err"].append(d["actual"].get("listCostUsd", d["actual"]["costUsd"]) - d["estimate"]["switchUsd"])
        rows.append(dict(task=name, passed=ok, cost=round(u["cost"], 4), calls=u["calls"], switches=u["switches"],
                         cache_hit=round(u["cacheRead"] / max(1, u["input"] + u["cacheRead"] + u["cacheWrite"]), 3),
                         wall_s=w, models=u["models"]))
    missing = [i for i in (ids or []) if not any(i in t for t in trials)]
    per_pass = (lambda x: x / n_pass if n_pass else None)
    return dict(
        job=str(job), tasks=len(trials), passed=n_pass, missing=missing,
        cost_total=agg["cost"], cost_per_pass=per_pass(agg["cost"]), paid_total=agg["paid"],
        cost_per_pass_split=dict(cached_input=per_pass(agg["cached"]), uncached_input=per_pass(agg["inc"]), output=per_pass(agg["out"])),
        cache_hit_rate=agg["read"] / max(1, agg["total_in"]),
        median_latency_s=statistics.median(agg["latencies"]) if agg["latencies"] else None,
        median_wall_s=statistics.median(agg["wall"]) if agg["wall"] else None,
        switches=agg["switches"], calls=agg["calls"], router_decisions=agg["decisions"], plugin_loaded_trials=agg["loaded"],
        provider_billed_calls=agg["provider_billed"],
        switch_estimate_error_median_usd=statistics.median(agg["est_err"]) if agg["est_err"] else None,
        rows=rows,
    )


def fmt(x, nd=4):
    return "n/a" if x is None else (f"{x:.{nd}f}" if isinstance(x, float) else str(x))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("split_dir", type=Path, help="e.g. runs/heldout (contains A/, B/, Best/)")
    ap.add_argument("--heldout", type=Path, help="HELDOUT.md: restrict to these ids")
    ap.add_argument("--json", type=Path, help="also write the full summary as JSON")
    ap.add_argument("--prices", type=Path, default=Path(__file__).resolve().parents[1] / "policy" / "reference-prices.json")
    a = ap.parse_args()
    REF_PRICES.update({k: v for k, v in json.loads(a.prices.read_text()).items() if not k.startswith("_")})
    ids = heldout_ids(a.heldout) if a.heldout else None
    out = {cfg: summarize(a.split_dir / cfg, ids) for cfg in ("A", "B", "Best") if (a.split_dir / cfg).exists()}
    if a.json:
        a.json.parent.mkdir(parents=True, exist_ok=True)
        a.json.write_text(json.dumps(out, indent=2, default=str))
    w = sys.stdout.write
    total = len(ids) if ids else "?"
    w("Costs are at list price (free models priced as their paid twins, policy/reference-prices.json).\n\n")
    w("| Config | Passed | Cost / passed task | cached in | uncached in | output | Cache hit | Median s / call | Median wall s / task | Switches |\n")
    w("|---|---|---|---|---|---|---|---|---|---|\n")
    for cfg, s in out.items():
        sp = s["cost_per_pass_split"]
        w(f"| {cfg} | {s['passed']}/{total} | ${fmt(s['cost_per_pass'])} | ${fmt(sp['cached_input'])} | ${fmt(sp['uncached_input'])} | ${fmt(sp['output'])} | "
          f"{100 * s['cache_hit_rate']:.1f}% | {fmt(s['median_latency_s'], 1)} | {fmt(s['median_wall_s'], 0)} | {s['switches']} |\n")
    for cfg, s in out.items():
        if s["missing"]:
            w(f"\n**{cfg}: missing ids (no result.json):** {', '.join(s['missing'])}\n")
        if cfg == "Best":
            w(f"\nBest: plugin `loaded` event found in {s['plugin_loaded_trials']}/{s['tasks']} trials; "
              f"{s['router_decisions']} router decisions; median (actual - estimated) cost on priced switches: ${fmt(s['switch_estimate_error_median_usd'], 5)}.\n")
        w(f"\n{cfg}: actually billed ${s['paid_total']:.4f} in total; list-price total ${s['cost_total']:.4f}.\n")


if __name__ == "__main__":
    main()
