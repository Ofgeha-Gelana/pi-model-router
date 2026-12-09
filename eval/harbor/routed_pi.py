"""Harbor agent: stock Pi (harbor.agents.installed.pi.Pi, Harbor 0.28.0) plus the
Copperline router installed as a global Pi extension.

Only `install` changes. The run command is Harbor's own Pi command
(`pi --print --mode json --session-dir <logs>/pi/sessions --provider P --model M ...`);
Pi auto-discovers extensions in ~/.pi/agent/extensions, so no flag is added.

Use with:  harbor run -a eval.harbor.routed_pi:RoutedPi -m openrouter/copperline/auto \
               --ak version=1.8.0 --ae ROUTER_ENGINE=rules ...

Router traces land next to Pi's sessions, in <logs>/pi/router-traces/, which Harbor
copies out with the trial's agent logs.
"""

from __future__ import annotations

import shlex
from pathlib import Path

from harbor.agents.installed.pi import Pi
from harbor.environments.base import BaseEnvironment

REPO = Path(__file__).resolve().parents[2]
PLUGIN = REPO / "plugin"
POLICY = REPO / "policy" / "router-policy.yaml"
PRICES = REPO / "policy" / "reference-prices.json"
REMOTE_STAGE = "/tmp/copperline-router"
EXT_DIR = "$HOME/.pi/agent/extensions/copperline-router"


class RoutedPi(Pi):
    async def install(self, environment: BaseEnvironment) -> None:
        await super().install(environment)
        await self.exec_as_agent(environment, command=f"rm -rf {REMOTE_STAGE} && mkdir -p {REMOTE_STAGE}/src")
        # Upload sources only (no node_modules); the policy goes beside them.
        await environment.upload_dir(PLUGIN / "src", f"{REMOTE_STAGE}/src")
        await environment.upload_file(PLUGIN / "package.json", f"{REMOTE_STAGE}/package.json")
        await environment.upload_file(POLICY, f"{REMOTE_STAGE}/router-policy.yaml")
        await environment.upload_file(PRICES, f"{REMOTE_STAGE}/reference-prices.json")
        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; . ~/.nvm/nvm.sh; "
                f"mkdir -p $HOME/.pi/agent/extensions && rm -rf {EXT_DIR} && "
                f"cp -r {shlex.quote(REMOTE_STAGE)} {EXT_DIR} && cd {EXT_DIR} && "
                # Runtime dep is yaml@2.9.0 only (the version Pi 1.8.0 itself ships).
                "npm install --omit=dev --ignore-scripts --no-audit --no-fund && "
                "pi --version && ls -la"
            ),
        )
