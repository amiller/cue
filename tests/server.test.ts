import assert from "node:assert/strict";
import test from "node:test";
import {
  ManualHeartbeat,
  MappedActionTool,
  CueHarness,
  SemanticModel,
  Triggers,
  transcriptObservation
} from "../packages/core/src/index.js";
import { startServer } from "../packages/server/src/index.js";

test("server accepts observations over HTTP and returns harness results", async () => {
  const model: SemanticModel = {
    infer({ state }) {
      return [
        {
          tool: "room.display_conversation_brief",
          arguments: { summary: state.transcriptText() }
        }
      ];
    }
  };
  const actions: unknown[] = [];
  const server = await startServer({
    port: 0,
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        heartbeats: [new ManualHeartbeat()],
        programs: [
          {
            name: "dashboard",
            model,
            allowedTools: ["room.display_conversation_brief"],
            triggers: [Triggers.onHeartbeat("manual")]
          }
        ],
        tools: [
          new MappedActionTool({
            name: "room.display_conversation_brief",
            description: "Update a compact public room summary.",
            mapper: (call) => [{ type: "dashboard.update", payload: call.arguments }]
          })
        ]
      });
    },
    onAction(action) {
      actions.push(action);
    }
  });

  try {
    const response = await fetch(`${server.url()}/sessions/demo/observations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        transcriptObservation("We need a smaller scope.", {
          timestamp: 1
        })
      )
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      results: Array<{ toolResults: Array<{ actions: Array<{ type: string }> }> }>;
    };
    assert.equal(body.results[0]?.toolResults[0]?.actions[0]?.type, "dashboard.update");
    assert.equal(actions.length, 1);

    const stateResponse = await fetch(`${server.url()}/sessions/demo/state`);
    const stateBody = (await stateResponse.json()) as {
      decisionHistory: Array<{ kind: string }>;
      decisionTrace: Array<{ call: { tool: string } }>;
    };
    assert.equal(stateBody.decisionHistory[0]?.kind, "tool_call");
    assert.equal(stateBody.decisionTrace[0]?.call.tool, "room.display_conversation_brief");
  } finally {
    await server.close();
  }
});
