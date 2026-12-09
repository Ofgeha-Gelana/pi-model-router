// Platform probe: does a model change made DURING an agent run take effect at the next
// LLM call? Run inside the container (never on a host with your keys):
//
//   pi -p --mode json -ne -e eval/platform/setmodel-probe.ts \
//      --provider openrouter --model google/gemma-4-26b-a4b-it:free \
//      "Run the shell command 'echo one', then 'echo two', then reply DONE."
//
// After the FIRST tool result, the probe calls pi.setModel(<other model>). It logs, for
// every assistant message, the model that actually answered. If the second assistant
// message names the other model, a mid-run pi.setModel applies at the next call.
// Output: probe lines on stderr and /tmp/setmodel-probe.jsonl.
// (The router itself does not depend on this: it uses a virtual model, whose route()
// Pi calls before every request.)

import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const OTHER = process.env.PROBE_OTHER_MODEL ?? "google/gemma-4-31b-it:free";
const LOG = "/tmp/setmodel-probe.jsonl";

export default function (pi: ExtensionAPI) {
	let switched = false;
	let n = 0;
	const log = (o: Record<string, unknown>) => {
		const line = JSON.stringify({ ts: new Date().toISOString(), ...o });
		appendFileSync(LOG, `${line}\n`);
		console.error(`[probe] ${line}`);
	};
	pi.on("tool_result", async (_e, ctx) => {
		if (switched) return;
		switched = true;
		const target = ctx.modelRegistry.find("openrouter", OTHER);
		const ok = target ? await pi.setModel(target) : false;
		log({ event: "setModel_called", during_run: !ctx.isIdle(), target: OTHER, ok });
	});
	pi.on("message_end", (e) => {
		const m = e.message as { role: string; provider?: string; model?: string };
		if (m.role !== "assistant") return;
		n++;
		log({ event: "assistant", index: n, answered_by: `${m.provider}/${m.model}`, after_switch: switched });
	});
}
