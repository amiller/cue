export interface ActionBoundaryPolicy {
  title?: string;
  actTool?: string;
  passTool?: string;
  actWhen: string[];
  passWhen: string[];
  whenUncertain?: string;
}

export function renderActionBoundary(policy: ActionBoundaryPolicy): string {
  const title = policy.title ?? "ACTION BOUNDARY";
  const actTool = policy.actTool ?? "the effectful tool";
  const passTool = policy.passTool ?? "observe.pass";
  const lines = [
    `## ${title}`,
    "",
    "First decide whether this cue should change the outside world.",
    "",
    `Call ${actTool} when:`,
    ...bulletList(policy.actWhen),
    "",
    `Call ${passTool} when:`,
    ...bulletList(policy.passWhen)
  ];

  if (policy.whenUncertain) {
    lines.push("", "When uncertain:", `- ${policy.whenUncertain}`);
  }

  return lines.join("\n");
}

function bulletList(items: string[]): string[] {
  return items.map((item) => `- ${item}`);
}
