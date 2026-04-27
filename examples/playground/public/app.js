const elements = {
  sessionIdLabel: document.querySelector("#sessionIdLabel"),
  statusDot: document.querySelector("#statusDot"),
  statusText: document.querySelector("#statusText"),
  refreshButton: document.querySelector("#refreshButton"),
  newSessionButton: document.querySelector("#newSessionButton"),
  startMicButton: document.querySelector("#startMicButton"),
  stopMicButton: document.querySelector("#stopMicButton"),
  transcriptForm: document.querySelector("#transcriptForm"),
  transcriptInput: document.querySelector("#transcriptInput"),
  speakerInput: document.querySelector("#speakerInput"),
  visionForm: document.querySelector("#visionForm"),
  visionInput: document.querySelector("#visionInput"),
  signalForm: document.querySelector("#signalForm"),
  signalNameInput: document.querySelector("#signalNameInput"),
  signalValueInput: document.querySelector("#signalValueInput"),
  jsonForm: document.querySelector("#jsonForm"),
  runtimeForm: document.querySelector("#runtimeForm"),
  jsonInput: document.querySelector("#jsonInput"),
  replayInput: document.querySelector("#replayInput"),
  replayDelayInput: document.querySelector("#replayDelayInput"),
  startReplayButton: document.querySelector("#startReplayButton"),
  stopReplayButton: document.querySelector("#stopReplayButton"),
  sendIdleButton: document.querySelector("#sendIdleButton"),
  clearActionsButton: document.querySelector("#clearActionsButton"),
  clearLogButton: document.querySelector("#clearLogButton"),
  currentPrompt: document.querySelector("#currentPrompt"),
  actionList: document.querySelector("#actionList"),
  transcriptState: document.querySelector("#transcriptState"),
  signalsState: document.querySelector("#signalsState"),
  toolList: document.querySelector("#toolList"),
  programList: document.querySelector("#programList"),
  providerList: document.querySelector("#providerList"),
  transcriptionSourceLabel: document.querySelector("#transcriptionSourceLabel"),
  transcriptionSourceDetail: document.querySelector("#transcriptionSourceDetail"),
  transcriptionSourcePill: document.querySelector("#transcriptionSourcePill"),
  visionSourceLabel: document.querySelector("#visionSourceLabel"),
  visionSourceDetail: document.querySelector("#visionSourceDetail"),
  visionSourcePill: document.querySelector("#visionSourcePill"),
  cueList: document.querySelector("#cueList"),
  heartbeatPunctuationInput: document.querySelector("#heartbeatPunctuationInput"),
  heartbeatWordCountInput: document.querySelector("#heartbeatWordCountInput"),
  wordCountThresholdInput: document.querySelector("#wordCountThresholdInput"),
  heartbeatTimeInput: document.querySelector("#heartbeatTimeInput"),
  timeIntervalInput: document.querySelector("#timeIntervalInput"),
  heartbeatSilenceInput: document.querySelector("#heartbeatSilenceInput"),
  hookTextInput: document.querySelector("#hookTextInput"),
  hookTextPatternsInput: document.querySelector("#hookTextPatternsInput"),
  hookSpeakerChangedInput: document.querySelector("#hookSpeakerChangedInput"),
  decisionList: document.querySelector("#decisionList"),
  observationList: document.querySelector("#observationList"),
  traceList: document.querySelector("#traceList"),
  logList: document.querySelector("#logList"),
  observationCountMetric: document.querySelector("#observationCountMetric"),
  decisionCountMetric: document.querySelector("#decisionCountMetric"),
  traceCountMetric: document.querySelector("#traceCountMetric"),
  actionCountMetric: document.querySelector("#actionCountMetric"),
  lastCueMetric: document.querySelector("#lastCueMetric"),
  inspectorTitle: document.querySelector("#inspectorTitle"),
  inspectorSubtitle: document.querySelector("#inspectorSubtitle"),
  inspectorBody: document.querySelector("#inspectorBody")
};

const inputModeButtons = [...document.querySelectorAll("[data-input-mode]")];
const inputPanes = [...document.querySelectorAll("[data-input-pane]")];

let sessionId = loadSessionId();
let audioSocket;
let mediaRecorder;
let mediaStream;
let replayRun = 0;
let refreshTimer;
let actionCount = 0;
let currentProviders = {};
const micCaptureAvailable = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);

elements.sessionIdLabel.textContent = sessionId;
elements.refreshButton.addEventListener("click", () => void refreshState());
elements.newSessionButton.addEventListener("click", startNewSession);
elements.startMicButton.addEventListener("click", startMic);
elements.stopMicButton.addEventListener("click", stopMic);
elements.transcriptForm.addEventListener("submit", handleTranscriptSubmit);
elements.visionForm.addEventListener("submit", handleVisionSubmit);
elements.signalForm.addEventListener("submit", handleSignalSubmit);
elements.jsonForm.addEventListener("submit", handleJsonSubmit);
elements.runtimeForm.addEventListener("submit", handleRuntimeSubmit);
elements.startReplayButton.addEventListener("click", () => void startReplay());
elements.stopReplayButton.addEventListener("click", stopReplay);
elements.sendIdleButton.addEventListener("click", () => void sendIdleObservation());
elements.clearActionsButton.addEventListener("click", clearActions);
elements.clearLogButton.addEventListener("click", () => elements.logList.replaceChildren());

for (const button of inputModeButtons) {
  button.addEventListener("click", () => setInputMode(button.dataset.inputMode));
}

if (!micCaptureAvailable) {
  elements.startMicButton.disabled = true;
  renderSourceStatus(currentProviders);
  log("Browser microphone capture unavailable. Use direct transcript input.");
}

showInspector("Nothing selected", "Click an observation, decision, trace item, or action.", {});
void refreshState();
refreshTimer = window.setInterval(() => void refreshState({ quiet: true }), 2500);
window.addEventListener("beforeunload", () => {
  window.clearInterval(refreshTimer);
  stopMic();
});

async function handleTranscriptSubmit(event) {
  event.preventDefault();
  const text = elements.transcriptInput.value.trim();
  if (!text) return;
  await sendTranscript(text, elements.speakerInput.value.trim() || undefined, "playground");
  elements.transcriptInput.select();
}

async function handleVisionSubmit(event) {
  event.preventDefault();
  const text = elements.visionInput.value.trim();
  if (!text) return;
  await postObservation({
    type: "vision.description",
    source: "playground-vlm",
    timestamp: nowSeconds(),
    payload: { text }
  });
}

async function handleSignalSubmit(event) {
  event.preventDefault();
  const name = elements.signalNameInput.value.trim();
  if (!name) return;
  await postObservation({
    type: "signal.value",
    source: "playground-signal",
    timestamp: nowSeconds(),
    payload: {
      name,
      value: parseSignalValue(elements.signalValueInput.value)
    }
  });
}

async function handleJsonSubmit(event) {
  event.preventDefault();
  const raw = elements.jsonInput.value.trim();
  if (!raw) return;

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    setStatus(`Invalid JSON: ${error.message}`, false, true);
    showInspector("Invalid JSON", "Observation JSON could not be parsed.", {
      error: String(error.message ?? error),
      raw
    });
    return;
  }

  if (Array.isArray(parsed)) {
    for (const observation of parsed) {
      await postObservation(withObservationDefaults(observation));
    }
    return;
  }

  await postObservation(withObservationDefaults(parsed));
}

async function handleRuntimeSubmit(event) {
  event.preventDefault();
  const config = runtimeConfigFromForm();
  setStatus("Applying runtime config", Boolean(mediaRecorder));

  const response = await fetch(`/sessions/${encodeURIComponent(sessionId)}/runtime`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(config)
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    setStatus(`Runtime config failed ${response.status}`, false, true);
    showInspector("Runtime config failed", `PATCH /sessions/${sessionId}/runtime failed.`, {
      status: response.status,
      body: errorText
    });
    return;
  }

  const body = await response.json();
  showInspector("Runtime config applied", "Active cues were replaced for this session.", body.runtime ?? {});
  await refreshState();
  setStatus(mediaRecorder ? "Listening" : "Idle", Boolean(mediaRecorder));
}

async function sendIdleObservation() {
  await postObservation({
    type: "transcription.stream_idle",
    source: "playground",
    timestamp: nowSeconds(),
    payload: {
      event: "stream_idle",
      idleForSeconds: 8,
      thresholdSeconds: 8
    }
  });
}

async function sendTranscript(text, speaker, source) {
  await postObservation({
    type: "transcript.segment",
    source,
    timestamp: nowSeconds(),
    payload: {
      text,
      isFinal: true,
      ...(speaker ? { speaker } : {})
    }
  });
}

async function postObservation(observation) {
  setStatus("Sending observation", Boolean(mediaRecorder));
  log(`-> ${observation.type}`);

  const response = await fetch(`/sessions/${encodeURIComponent(sessionId)}/observations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(observation)
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    setStatus(`Server error ${response.status}`, false, true);
    log(errorText || `Server error ${response.status}`, "error");
    showInspector("Server error", `POST /sessions/${sessionId}/observations failed.`, {
      status: response.status,
      body: errorText
    });
    return;
  }

  const body = await response.json();
  handleHarnessResults(body.results ?? []);
  await refreshState();
  setStatus(mediaRecorder ? "Listening" : "Idle", Boolean(mediaRecorder));
}

async function startReplay() {
  const lines = parseReplay(elements.replayInput.value);
  if (!lines.length) {
    log("Replay has no transcript lines.");
    return;
  }

  const runId = ++replayRun;
  const delayMs = Math.max(0, Number(elements.replayDelayInput.value) || 0);
  elements.startReplayButton.disabled = true;
  elements.stopReplayButton.disabled = false;
  setStatus("Replaying transcript", Boolean(mediaRecorder));
  setInputMode("replay");

  for (const line of lines) {
    if (runId !== replayRun) break;
    await sendTranscript(line.text, line.speaker, "replay");
    if (delayMs > 0) {
      await sleep(delayMs);
    }
  }

  if (runId === replayRun) {
    elements.startReplayButton.disabled = false;
    elements.stopReplayButton.disabled = true;
    setStatus(mediaRecorder ? "Listening" : "Idle", Boolean(mediaRecorder));
  }
}

function stopReplay() {
  replayRun += 1;
  elements.startReplayButton.disabled = false;
  elements.stopReplayButton.disabled = true;
  setStatus(mediaRecorder ? "Listening" : "Idle", Boolean(mediaRecorder));
}

async function startMic() {
  if (audioSocket || mediaRecorder) return;

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioSocket = new WebSocket(transcriptionUrl());
    audioSocket.binaryType = "arraybuffer";
    audioSocket.onopen = () => setStatus("Connecting transcription", false);
    audioSocket.onerror = () => setStatus("Transcription socket error", false, true);
    audioSocket.onclose = () => {
      stopRecorderOnly();
      audioSocket = undefined;
      setMicButtons(false);
      setStatus("Idle", false);
    };
    audioSocket.onmessage = (event) => handleTranscriptionMessage(event);
    setMicButtons(true);
  } catch (error) {
    stopMic();
    setStatus(String(error?.message ?? error), false, true);
  }
}

function stopMic() {
  if (audioSocket?.readyState === WebSocket.OPEN) {
    audioSocket.send(JSON.stringify({ type: "finalize" }));
    audioSocket.close();
  }
  audioSocket = undefined;
  stopRecorderOnly();
  setMicButtons(false);
}

function startRecorder() {
  if (!mediaStream || mediaRecorder || audioSocket?.readyState !== WebSocket.OPEN) return;
  const options = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
    ? { mimeType: "audio/webm;codecs=opus" }
    : {};
  mediaRecorder = new MediaRecorder(mediaStream, options);
  mediaRecorder.ondataavailable = async (event) => {
    if (!event.data.size || audioSocket?.readyState !== WebSocket.OPEN) return;
    audioSocket.send(await event.data.arrayBuffer());
  };
  mediaRecorder.start(250);
  setStatus("Listening", true);
  renderSourceStatus(currentProviders);
}

function stopRecorderOnly() {
  if (mediaRecorder?.state !== "inactive") {
    mediaRecorder.stop();
  }
  mediaRecorder = undefined;

  for (const track of mediaStream?.getTracks() ?? []) {
    track.stop();
  }
  mediaStream = undefined;
}

function handleTranscriptionMessage(event) {
  let message;
  try {
    message = JSON.parse(event.data);
  } catch {
    return;
  }

  if (message.type === "transcriber.ready") {
    log(`transcriber ready: ${message.provider ?? "unknown"}`);
    startRecorder();
    return;
  }

  if (message.type === "transcript") {
    if (message.isFinal || message.speechFinal) {
      log(`transcript: ${message.transcript}`);
    }
    return;
  }

  if (message.type === "transcriber.lifecycle") {
    log(`lifecycle: ${message.event}`);
    handleHarnessResults(message.results ?? []);
    void refreshState();
    return;
  }

  if (message.type === "harness.results") {
    handleHarnessResults(message.results ?? []);
    void refreshState();
    return;
  }

  if (message.type === "error") {
    setStatus(message.error ?? "Transcription error", false, true);
    log(message.error ?? "Transcription error", "error");
  }
}

async function refreshState(options = {}) {
  const response = await fetch(`/sessions/${encodeURIComponent(sessionId)}/state`).catch(() => undefined);
  if (!response?.ok) {
    if (!options.quiet) {
      setStatus("State unavailable", Boolean(mediaRecorder), true);
    }
    return;
  }

  const body = await response.json();
  renderState(body);
}

function renderState(body) {
  const state = body.state ?? {};
  const decisionHistory = body.decisionHistory ?? [];
  const decisionTrace = body.decisionTrace ?? [];
  const observations = body.recentObservations ?? [];

  elements.transcriptState.textContent = state.transcript || "";
  elements.signalsState.textContent = JSON.stringify(state.signals ?? {}, null, 2);
  elements.observationCountMetric.textContent = String(state.observationCount ?? observations.length ?? 0);
  elements.decisionCountMetric.textContent = String(state.decisionCount ?? decisionHistory.length ?? 0);
  elements.traceCountMetric.textContent = String(state.traceCount ?? decisionTrace.length ?? 0);
  elements.lastCueMetric.textContent = lastCueLabel(decisionTrace);

  renderTools(body.tools ?? []);
  renderPrograms(body.programs ?? []);
  renderRuntime(body.runtime ?? {});
  renderDecisionHistory(decisionHistory);
  renderTrace(decisionTrace);
  renderObservations(observations);
}

function renderRuntime(runtime) {
  currentProviders = runtime.providers ?? {};
  renderProviders(runtime.providers ?? {});
  renderSourceStatus(runtime.providers ?? {});
  renderCues(runtime.cues ?? []);
  if (!elements.runtimeForm.contains(document.activeElement)) {
    hydrateRuntimeForm(runtime);
  }
}

function renderProviders(providers) {
  elements.providerList.replaceChildren();
  const rows = [
    ["Transcription", providers.transcription],
    ["VLM", providers.vlm],
    ["LLM", providers.llm]
  ];

  for (const [label, provider] of rows) {
    const summary = providerSummary(provider);
    const item = document.createElement("li");
    const top = document.createElement("div");
    const name = document.createElement("strong");
    const detail = document.createElement("span");
    top.className = "provider-row";
    name.textContent = label;
    detail.textContent = summary;
    top.append(name, detail);
    item.append(top);
    makeInspectable(item, `${label} provider`, summary, provider ?? {});
    elements.providerList.append(item);
  }
}

function renderSourceStatus(providers) {
  const transcription = providers.transcription ?? {};
  const vision = providers.vlm ?? {};
  const transcriptionName = providerSummary(transcription);
  const visionName = providerSummary(vision);

  elements.transcriptionSourceLabel.textContent =
    transcription.provider === "none" ? "No transcription provider" : transcriptionName;

  if (!micCaptureAvailable) {
    setSourcePill(elements.transcriptionSourcePill, "unavailable", "error");
    elements.transcriptionSourceDetail.textContent = "Browser microphone capture is unavailable.";
  } else if (mediaRecorder) {
    setSourcePill(elements.transcriptionSourcePill, "on", "ok");
    elements.transcriptionSourceDetail.textContent = "Browser microphone is streaming into the configured provider.";
  } else if (audioSocket) {
    setSourcePill(elements.transcriptionSourcePill, "opening", "pending");
    elements.transcriptionSourceDetail.textContent = "Opening transcription websocket.";
  } else if (transcription.provider && transcription.provider !== "none") {
    setSourcePill(elements.transcriptionSourcePill, "ready", "ready");
    elements.transcriptionSourceDetail.textContent = "Provider configured. Connect a microphone stream to turn it on.";
  } else {
    setSourcePill(elements.transcriptionSourcePill, "off", "off");
    elements.transcriptionSourceDetail.textContent = "No transcription provider configured for this server.";
  }

  elements.visionSourceLabel.textContent = vision.provider === "none" ? "No VLM provider" : visionName;
  if (vision.provider && vision.provider !== "none") {
    setSourcePill(elements.visionSourcePill, "ready", "ready");
    elements.visionSourceDetail.textContent =
      "Provider configured. Vision observations can stream through the server vision socket.";
  } else {
    setSourcePill(elements.visionSourcePill, "off", "off");
    elements.visionSourceDetail.textContent = "No VLM provider configured. Use the Vision tab to inject test descriptions.";
  }
}

function setSourcePill(element, text, tone) {
  element.textContent = text;
  element.className = `source-pill ${tone}`.trim();
}

function renderCues(cues) {
  elements.cueList.replaceChildren();
  if (!cues.length) {
    appendEmptyItem(elements.cueList, "No cues configured.");
    return;
  }

  for (const cue of cues) {
    const item = document.createElement("li");
    item.className = "pill cue-pill";
    item.textContent = cueLabel(cue);
    makeInspectable(item, "Cue", cue.name ?? "unknown", cue);
    elements.cueList.append(item);
  }
}

function hydrateRuntimeForm(runtime) {
  const cues = runtime.cues ?? [];
  const byName = new Map(cues.map((cue) => [cue.name, cue]));

  elements.heartbeatPunctuationInput.checked = byName.has("punctuation");
  elements.heartbeatWordCountInput.checked = byName.has("word_count");
  elements.wordCountThresholdInput.value = String(byName.get("word_count")?.config?.threshold ?? 24);
  const intervalCue = byName.get("interval") ?? byName.get("time");
  elements.heartbeatTimeInput.checked = Boolean(intervalCue);
  elements.timeIntervalInput.value = String(intervalCue?.config?.intervalSeconds ?? 12);
  elements.heartbeatSilenceInput.checked = byName.has("idle") || byName.has("silence");

  const textCue = byName.get("text");
  elements.hookTextInput.checked = Boolean(textCue);
  elements.hookTextPatternsInput.value = listInputValue(textCue?.config?.patterns, "cue,reset,new scene");
  elements.hookSpeakerChangedInput.checked = byName.has("speaker_changed");
}

function runtimeConfigFromForm() {
  const cues = [];
  if (elements.heartbeatPunctuationInput.checked) {
    cues.push({ type: "punctuation" });
  }
  if (elements.heartbeatWordCountInput.checked) {
    cues.push({
      type: "word_count",
      threshold: positiveInputValue(elements.wordCountThresholdInput, 24)
    });
  }
  if (elements.heartbeatTimeInput.checked) {
    cues.push({
      type: "interval",
      intervalSeconds: positiveInputValue(elements.timeIntervalInput, 12)
    });
  }
  if (elements.heartbeatSilenceInput.checked) {
    cues.push({ type: "idle" });
  }

  if (elements.hookTextInput.checked) {
    cues.push({
      type: "text",
      patterns: splitList(elements.hookTextPatternsInput.value, ["cue"])
    });
  }
  if (elements.hookSpeakerChangedInput.checked) {
    cues.push({ type: "speaker_changed" });
  }

  return { cues };
}

function renderTools(tools) {
  elements.toolList.replaceChildren();
  if (!tools.length) {
    appendEmptyItem(elements.toolList, "No tools exposed.");
    return;
  }

  for (const tool of tools) {
    const item = createCardItem({
      title: tool.name ?? "unknown",
      subtitle: tool.description ?? "",
      pills: [{ text: `cooldown ${tool.metadata?.cooldownSeconds ?? 0}s` }]
    });
    makeInspectable(item, "Tool", tool.name ?? "unknown", tool);
    elements.toolList.append(item);
  }
}

function renderPrograms(programs) {
  elements.programList.replaceChildren();
  if (!programs.length) {
    appendEmptyItem(elements.programList, "No programs loaded.");
    return;
  }

  for (const program of programs) {
    const tools = program.allowedTools ?? ["observe.pass"];
    const item = createCardItem({
      title: program.name ?? "unknown",
      subtitle: `trigger mode ${program.triggerMode ?? "any"}`,
      pills: tools.map((tool) => ({ text: tool }))
    });
    makeInspectable(item, "Program", program.name ?? "unknown", program);
    elements.programList.append(item);
  }
}

function renderDecisionHistory(items) {
  elements.decisionList.replaceChildren();
  if (!items.length) {
    appendEmptyItem(elements.decisionList, "No decisions yet.");
    return;
  }

  for (const item of [...items].reverse()) {
    if (item.kind === "pass_span") {
      const element = createCardItem({
        title: `Passed ${item.count} time${item.count === 1 ? "" : "s"}`,
        subtitle: item.lastReason ?? "No action.",
        pills: [
          { text: "pass", tone: "pass" },
          { text: topKey(item.cueNames ?? item.heartbeatNames) || "cue" },
          { text: durationLabel(item.startedAt, item.endedAt) }
        ]
      });
      makeInspectable(element, "Pass span", `${item.count} pass decisions`, item);
      elements.decisionList.append(element);
      continue;
    }

    const args = item.call?.arguments ?? {};
    const element = createCardItem({
      title: item.call?.tool ?? "unknown tool",
      subtitle: promptPreview(args) || item.call?.reason || "Tool call",
      pills: [
        { text: item.result?.status ?? "unknown", tone: item.result?.status === "ok" ? "ok" : "error" },
        { text: (item.cue ?? item.heartbeat)?.name ?? "cue" },
        { text: formatTime(item.timestamp) }
      ],
      detail: compactJson(args, 420)
    });
    makeInspectable(element, "Decision", item.call?.tool ?? "unknown tool", item);
    elements.decisionList.append(element);
  }
}

function renderTrace(items) {
  elements.traceList.replaceChildren();
  if (!items.length) {
    appendEmptyItem(elements.traceList, "No trace yet.");
    return;
  }

  for (const item of [...items].reverse()) {
    const tool = item.call?.tool ?? "unknown tool";
    const cue = item.cue ?? item.heartbeat;
    const element = createCardItem({
      title: tool,
      subtitle: `${cue?.kind ?? "cue"}:${cue?.name ?? "cue"}`,
      pills: [
        { text: item.result?.status ?? "unknown", tone: item.result?.status === "ok" ? "ok" : "error" },
        { text: tool === "observe.pass" ? "pass" : "tool", tone: tool === "observe.pass" ? "pass" : undefined },
        { text: formatTime(item.call?.timestamp) }
      ]
    });
    makeInspectable(element, "Trace", tool, item);
    elements.traceList.append(element);
  }
}

function renderObservations(items) {
  elements.observationList.replaceChildren();
  if (!items.length) {
    appendEmptyItem(elements.observationList, "No observations yet.");
    return;
  }

  for (const observation of [...items].reverse()) {
    const element = createCardItem({
      title: observation.type ?? "unknown",
      subtitle: observationSummary(observation),
      pills: [
        { text: observation.source ?? "unknown" },
        { text: formatTime(observation.timestamp) }
      ]
    });
    makeInspectable(element, "Observation", observation.type ?? "unknown", observation);
    elements.observationList.append(element);
  }
}

function handleHarnessResults(results) {
  for (const result of results) {
    for (const cue of result.cues ?? []) {
      log(`cue: ${cue.name}`);
    }
    for (const toolResult of result.toolResults ?? []) {
      for (const action of toolResult.actions ?? []) {
        appendAction(action, toolResult.tool);
      }
    }
  }
}

function appendAction(action, tool) {
  actionCount += 1;
  elements.actionCountMetric.textContent = String(actionCount);

  const item = createCardItem({
    title: action.type ?? "action",
    subtitle: promptPreview(action.payload ?? {}) || `from ${tool}`,
    pills: [
      { text: "action", tone: "action" },
      { text: tool },
      { text: new Date().toLocaleTimeString() }
    ],
    detail: compactJson(action.payload ?? {}, 500)
  });
  makeInspectable(item, "Action", action.type ?? "action", { action, tool, receivedAt: nowSeconds() });
  elements.actionList.prepend(item);
  trimList(elements.actionList, 80);

  if (action.type === "video.update_prompt" && action.payload?.prompt) {
    elements.currentPrompt.classList.remove("muted");
    elements.currentPrompt.textContent = String(action.payload.prompt);
  }
}

function clearActions() {
  actionCount = 0;
  elements.actionCountMetric.textContent = "0";
  elements.actionList.replaceChildren();
  elements.currentPrompt.textContent = "No video prompt yet.";
  elements.currentPrompt.classList.add("muted");
}

function startNewSession() {
  stopMic();
  stopReplay();
  sessionId = createSessionId();
  localStorage.setItem("cue.playground.sessionId", sessionId);
  elements.sessionIdLabel.textContent = sessionId;
  clearActions();
  elements.logList.replaceChildren();
  showInspector("New session", sessionId, { sessionId });
  void refreshState();
}

function setInputMode(mode) {
  if (!mode) return;
  for (const button of inputModeButtons) {
    const active = button.dataset.inputMode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  }
  for (const pane of inputPanes) {
    const active = pane.dataset.inputPane === mode;
    pane.classList.toggle("active", active);
    pane.hidden = !active;
  }
}

function createCardItem(options) {
  const item = document.createElement("li");
  const topLine = document.createElement("div");
  const title = document.createElement("span");
  const subtitle = document.createElement("div");

  topLine.className = "item-topline";
  title.className = "item-title";
  subtitle.className = "item-subtitle";
  title.textContent = options.title;
  subtitle.textContent = options.subtitle ?? "";
  topLine.append(title);
  item.append(topLine);
  if (options.subtitle) item.append(subtitle);

  if (options.pills?.length) {
    const pillRow = document.createElement("div");
    pillRow.className = "pill-row";
    for (const pill of options.pills) {
      const pillElement = document.createElement("span");
      pillElement.className = `pill ${pill.tone ?? ""}`.trim();
      pillElement.textContent = pill.text;
      pillRow.append(pillElement);
    }
    item.append(pillRow);
  }

  if (options.detail) {
    const detail = document.createElement("span");
    detail.className = "json";
    detail.textContent = options.detail;
    item.append(detail);
  }

  return item;
}

function makeInspectable(element, title, subtitle, payload) {
  element.classList.add("clickable");
  element.tabIndex = 0;
  element.setAttribute("role", "button");
  element.addEventListener("click", () => showInspector(title, subtitle, payload));
  element.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      showInspector(title, subtitle, payload);
    }
  });
}

function showInspector(title, subtitle, payload) {
  elements.inspectorTitle.textContent = title;
  elements.inspectorSubtitle.textContent = subtitle;
  elements.inspectorBody.textContent = compactJson(payload, 8000);
}

function appendEmptyItem(list, text) {
  const item = document.createElement("li");
  item.className = "empty-state";
  item.textContent = text;
  list.append(item);
}

function parseReplay(raw) {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const timestampMatch = line.match(/^\[[^\]]+\]\s*([^:]+):\s*(.+)$/);
      if (timestampMatch) {
        return {
          speaker: normalizeSpeaker(timestampMatch[1]),
          text: timestampMatch[2].trim()
        };
      }

      const speakerMatch = line.match(/^([^:]{1,40}):\s*(.+)$/);
      if (speakerMatch) {
        return {
          speaker: normalizeSpeaker(speakerMatch[1]),
          text: speakerMatch[2].trim()
        };
      }

      return { text: line };
    })
    .filter((line) => line.text);
}

function normalizeSpeaker(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function withObservationDefaults(observation) {
  return {
    source: "playground",
    timestamp: nowSeconds(),
    payload: {},
    ...observation
  };
}

function parseSignalValue(value) {
  const trimmed = String(value).trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  const number = Number(trimmed);
  return Number.isFinite(number) && trimmed !== "" ? number : trimmed;
}

function transcriptionUrl() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/sessions/${encodeURIComponent(sessionId)}/transcription`;
}

function setMicButtons(listening) {
  elements.startMicButton.disabled = listening || !micCaptureAvailable;
  elements.stopMicButton.disabled = !listening;
  renderSourceStatus(currentProviders);
}

function setStatus(text, live, error = false) {
  elements.statusText.textContent = text;
  elements.statusDot.classList.toggle("live", live && !error);
  elements.statusDot.classList.toggle("error", error);
}

function log(text, level = "info") {
  const item = createCardItem({
    title: text,
    subtitle: new Date().toLocaleTimeString(),
    pills: [{ text: level }]
  });
  elements.logList.prepend(item);
  trimList(elements.logList, 100);
}

function compactJson(value, maxLength = 900) {
  const json = JSON.stringify(value, null, 2);
  if (json.length <= maxLength) return json;
  return `${json.slice(0, Math.max(0, maxLength - 3))}...`;
}

function observationSummary(observation) {
  const payload = observation.payload ?? {};
  if (typeof payload.text === "string") return payload.text;
  if (typeof payload.event === "string") return payload.event;
  if (typeof payload.name === "string") return `${payload.name}: ${String(payload.value)}`;
  return compactJson(payload, 160).replace(/\s+/g, " ");
}

function promptPreview(value) {
  if (!value || typeof value !== "object") return "";
  const prompt = value.prompt;
  if (typeof prompt !== "string") return "";
  return prompt.length > 180 ? `${prompt.slice(0, 177)}...` : prompt;
}

function listInputValue(value, fallback) {
  if (Array.isArray(value) && value.length) return value.join(",");
  return fallback;
}

function splitList(value, fallback) {
  const values = String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return values.length ? values : fallback;
}

function positiveInputValue(input, fallback) {
  const value = Number(input.value);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function providerSummary(provider) {
  if (!provider || !provider.provider || provider.provider === "none") return "none";
  const config = provider.config ?? {};
  const model = config.model ? ` / ${config.model}` : "";
  const name = provider.name ? `:${provider.name}` : "";
  return `${provider.provider}${name}${model}`;
}

function cueLabel(cue) {
  const name = cue?.name ?? "unknown";
  const config = cue?.config ?? {};
  if (name === "word_count" && config.threshold !== undefined) {
    return `word_count:${config.threshold}`;
  }
  if ((name === "interval" || name === "time") && config.intervalSeconds !== undefined) {
    return `${name}:${config.intervalSeconds}s`;
  }
  if (name === "idle") return "idle:provider";
  if (name === "silence" && config.silenceSeconds !== undefined) {
    return `silence:${config.silenceSeconds}s`;
  }
  return name;
}

function lastCueLabel(trace) {
  const last = trace?.at?.(-1);
  if (!last) return "none";
  const cue = last.cue ?? last.heartbeat;
  if (!cue) return "unknown";
  return `${cue.kind ?? "cue"}:${cue.name ?? "unknown"}`;
}

function topKey(record) {
  if (!record || typeof record !== "object") return "";
  let best = "";
  let bestValue = -Infinity;
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "number" && value > bestValue) {
      best = key;
      bestValue = value;
    }
  }
  return best;
}

function durationLabel(startedAt, endedAt) {
  if (typeof startedAt !== "number" || typeof endedAt !== "number") return "0s";
  return `${Math.max(0, Math.round(endedAt - startedAt))}s`;
}

function formatTime(timestamp) {
  if (typeof timestamp !== "number") return "";
  return new Date(timestamp * 1000).toLocaleTimeString();
}

function nowSeconds() {
  return Date.now() / 1000;
}

function sleep(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function loadSessionId() {
  const existing = localStorage.getItem("cue.playground.sessionId");
  if (existing) return existing;
  const next = createSessionId();
  localStorage.setItem("cue.playground.sessionId", next);
  return next;
}

function createSessionId() {
  if (crypto.randomUUID) return `playground-${crypto.randomUUID()}`;
  return `playground-${Date.now()}`;
}

function trimList(list, maxItems) {
  while (list.children.length > maxItems) {
    list.lastElementChild?.remove();
  }
}
