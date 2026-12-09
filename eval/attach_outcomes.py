#!/usr/bin/env python3
"""Fill `outcome` in every router decision record from the Harbor verifier result,
and write one combined file per job: <job>/decisions_with_outcomes.jsonl.

    python3 eval/attach_outcomes.py runs/heldout/Best runs/tuning/Best
"""

import json
import sys
from pathlib import Path


def main():
    for job in map(Path, sys.argv[1:]):
        out = job / "decisions_with_outcomes.jsonl"
        n = 0
        with out.open("w") as f:
            for rp in sorted(job.glob("*/result.json")):
                r = json.loads(rp.read_text())
                rewards = (r.get("verifier_result") or {}).get("rewards")
                outcome = "error" if not rewards else ("pass" if float(rewards.get("reward", next(iter(rewards.values())))) >= 1 else "fail")
                for dp in rp.parent.glob("agent/pi/router-traces/decisions.jsonl"):
                    for line in dp.open():
                        d = json.loads(line)
                        d["outcome"] = outcome
                        d["task_id"] = d.get("task_id") or r.get("task_name")
                        f.write(json.dumps(d) + "\n")
                        n += 1
        print(f"{job}: {n} records -> {out}")


if __name__ == "__main__":
    main()
