import {
  Action,
  HarnessResult,
  JsonObject,
  Observation,
  ToolResult
} from "../../shared/types/cue-protocol.types.js";

export interface ObservationReplayTarget {
  ingest(observation: Observation): Promise<HarnessResult>;
}

export interface ReplayStep {
  id?: string;
  position?: number;
  observation: Observation;
  metadata?: JsonObject;
}

export interface ReplayDecisionRecord {
  stepId?: string;
  position?: number;
  timestamp: number;
  observationId?: string;
  cueNames: string[];
  tool: string;
  arguments: JsonObject;
  status: ToolResult["status"] | "unknown";
  actions: Action[];
  error?: string;
  metadata?: JsonObject;
}

export interface ObservationReplayReport {
  results: HarnessResult[];
  decisions: ReplayDecisionRecord[];
  summary: {
    steps: number;
    cues: number;
    decisions: number;
  };
}

export async function replayObservations(
  target: ObservationReplayTarget,
  steps: ReplayStep[]
): Promise<ObservationReplayReport> {
  const results: HarnessResult[] = [];
  const decisions: ReplayDecisionRecord[] = [];
  let cueCount = 0;

  for (const step of steps) {
    const result = await target.ingest(step.observation);
    results.push(result);
    cueCount += result.cues.length;
    decisions.push(...decisionsFromHarnessResult(result, step));
  }

  return {
    results,
    decisions,
    summary: {
      steps: steps.length,
      cues: cueCount,
      decisions: decisions.length
    }
  };
}

export function decisionsFromHarnessResult(
  result: HarnessResult,
  step?: ReplayStep
): ReplayDecisionRecord[] {
  const cueNames = result.cues.map((cue) => cue.name);
  const records: ReplayDecisionRecord[] = [];

  for (let index = 0; index < result.toolCalls.length; index += 1) {
    const call = result.toolCalls[index];
    if (!call) continue;

    const toolResult = result.toolResults[index];
    records.push({
      stepId: step?.id,
      position: step?.position,
      timestamp: call.timestamp,
      observationId: result.observation.id,
      cueNames,
      tool: call.tool,
      arguments: call.arguments,
      status: toolResult?.status ?? "unknown",
      actions: toolResult?.actions ?? [],
      error: toolResult?.error,
      metadata: step?.metadata
    });
  }

  return records;
}
