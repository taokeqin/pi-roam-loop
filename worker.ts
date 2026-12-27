// The loop plugin on a session's worker: one always-installed Durable extension with the loop job task and the four
// loop tools, offered directly to the model and kept to the session's main conversation (`scope: "main"`).
//
// The tools and the task are installed in every conversation of the session; the job task is resolved by name from
// the registry, so a sleeping loop resumes after a worker restart and delivers into its own conversation.

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { loopPlugin } from "./plugin.ts";
import { LoopJob } from "./tasks.ts";
import { listTool, nextTool, startTool, stopTool } from "./tools.ts";

export default defineFacet((_host, self) => {
	self.contribute(HarnessPlugins, [
		defineExtension({
			name: loopPlugin.id("agent"),
			tasks: [LoopJob],
			tools: [startTool(), nextTool(), stopTool(), listTool()],
		}),
	]);
});
