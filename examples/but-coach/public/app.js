const elements = {
  startButton: document.querySelector("#startButton"),
  stopButton: document.querySelector("#stopButton"),
  newSessionButton: document.querySelector("#newSessionButton"),
  refreshButton: document.querySelector("#refreshButton"),
  voiceFeedbackToggle: document.querySelector("#voiceFeedbackToggle"),
  manualForm: document.querySelector("#manualForm"),
  manualInput: document.querySelector("#manualInput"),
  statusDot: document.querySelector("#statusDot"),
  statusText: document.querySelector("#statusText"),
  feedbackPanel: document.querySelector("#feedbackPanel"),
  feedbackHeadline: document.querySelector("#feedbackHeadline"),
  feedbackText: document.querySelector("#feedbackText"),
  feedbackAlternative: document.querySelector("#feedbackAlternative"),
  interimText: document.querySelector("#interimText"),
  transcriptList: document.querySelector("#transcriptList"),
  decisionList: document.querySelector("#decisionList"),
  sessionIdLabel: document.querySelector("#sessionIdLabel")
};

let sessionId = loadSessionId();
let audioSocket;
let mediaRecorder;
let mediaStream;
let audioContext;
let lastSocketError = false;

elements.sessionIdLabel.textContent = sessionId;
elements.startButton.addEventListener("click", startListening);
elements.stopButton.addEventListener("click", stopListening);
elements.newSessionButton.addEventListener("click", startNewSession);
elements.refreshButton.addEventListener("click", refreshState);
elements.manualForm.addEventListener("submit", handleManualSubmit);

if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
  elements.startButton.disabled = true;
  setStatus("Browser microphone streaming unavailable. Use the text box.", false);
} else {
  setStatus("Idle", false);
}

void refreshState();

async function startListening() {
  if (mediaRecorder || audioSocket) return;

  try {
    ensureAudioContext();
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    lastSocketError = false;
    audioSocket = new WebSocket(transcriptionUrl());
    audioSocket.binaryType = "arraybuffer";
    audioSocket.onopen = () => setStatus("Connecting to Deepgram", false);
    audioSocket.onerror = () => {
      lastSocketError = true;
      setStatus("Transcription socket error", false);
    };
    audioSocket.onclose = () => {
      stopRecorderOnly();
      setButtons(false);
      if (!lastSocketError) {
        setStatus("Idle", false);
      }
    };
    audioSocket.onmessage = (event) => handleSocketMessage(event);
    setButtons(true);
  } catch (error) {
    stopListening();
    setStatus(String(error?.message ?? error), false);
  }
}

function stopListening() {
  if (audioSocket?.readyState === WebSocket.OPEN) {
    audioSocket.send(JSON.stringify({ type: "finalize" }));
    audioSocket.close();
  }
  audioSocket = undefined;
  stopRecorderOnly();
  setButtons(false);
  setStatus("Idle", false);
}

function startRecorder() {
  if (!mediaStream || mediaRecorder) return;

  const options = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
    ? { mimeType: "audio/webm;codecs=opus" }
    : {};
  mediaRecorder = new MediaRecorder(mediaStream, options);
  mediaRecorder.ondataavailable = async (event) => {
    if (!event.data.size || audioSocket?.readyState !== WebSocket.OPEN) return;
    audioSocket.send(await event.data.arrayBuffer());
  };
  mediaRecorder.start(250);
  setStatus("Listening through Deepgram", true);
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

function handleSocketMessage(event) {
  const message = JSON.parse(event.data);

  if (message.type === "transcriber.ready") {
    startRecorder();
    return;
  }

  if (message.type === "transcript") {
    if (message.isFinal || message.speechFinal) {
      elements.interimText.textContent = "";
      addTranscript(message.transcript, "deepgram");
    } else {
      elements.interimText.textContent = message.transcript;
    }
    return;
  }

  if (message.type === "harness.results") {
    handleHarnessResults(message.results ?? []);
    void refreshState();
    return;
  }

  if (message.type === "error") {
    lastSocketError = true;
    setStatus(message.error ?? "Transcription error", false);
  }
}

function startNewSession() {
  stopListening();
  sessionId = createSessionId();
  localStorage.setItem("cue.butCoach.sessionId", sessionId);
  elements.sessionIdLabel.textContent = sessionId;
  elements.transcriptList.replaceChildren();
  elements.decisionList.replaceChildren();
  elements.interimText.textContent = "";
  elements.feedbackPanel.classList.add("quiet");
  elements.feedbackHeadline.textContent = "Waiting for speech";
  elements.feedbackText.textContent =
    "Say a sentence with the target word to see the harness call a tool.";
  elements.feedbackAlternative.textContent = "";
}

async function handleManualSubmit(event) {
  event.preventDefault();
  const text = elements.manualInput.value.trim();
  if (!text) return;
  await submitTranscript(text, "manual-input");
  elements.manualInput.select();
}

async function submitTranscript(text, source) {
  addTranscript(text, source);
  setStatus("Sending observation", Boolean(mediaRecorder));

  const response = await fetch(`/sessions/${encodeURIComponent(sessionId)}/observations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "transcript.segment",
      source,
      timestamp: Date.now() / 1000,
      payload: {
        text,
        isFinal: true,
        speaker: "me"
      }
    })
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    setStatus(`Server error: ${response.status} ${errorText}`, false);
    return;
  }

  const body = await response.json();
  handleHarnessResults(body.results ?? []);
  await refreshState();
  setStatus(mediaRecorder ? "Listening through Deepgram" : "Idle", Boolean(mediaRecorder));
}

function handleHarnessResults(results) {
  for (const result of results) {
    for (const toolResult of result.toolResults ?? []) {
      for (const action of toolResult.actions ?? []) {
        if (action.type === "coach.feedback") {
          showFeedback(action.payload ?? {});
        }
      }
    }
  }
}

async function refreshState() {
  const response = await fetch(`/sessions/${encodeURIComponent(sessionId)}/state`);
  if (!response.ok) return;
  const body = await response.json();
  renderDecisionHistory(body.decisionHistory ?? []);
}

function showFeedback(payload) {
  elements.feedbackPanel.classList.remove("quiet");
  elements.feedbackPanel.classList.remove("active");
  void elements.feedbackPanel.offsetWidth;
  elements.feedbackPanel.classList.add("active");

  elements.feedbackHeadline.textContent = String(payload.headline ?? "Pause.");
  elements.feedbackText.textContent = String(payload.feedback ?? "");
  elements.feedbackAlternative.textContent = payload.alternative
    ? `Alternative: ${payload.alternative}`
    : "";

  playTone();
  if (elements.voiceFeedbackToggle.checked) {
    speak("Try replacing that connector with and.");
  }
}

function addTranscript(text, source) {
  const item = document.createElement("li");
  const meta = document.createElement("span");
  const content = document.createElement("span");
  meta.className = "meta";
  meta.textContent = `${new Date().toLocaleTimeString()} - ${source}`;
  content.textContent = text;
  item.append(meta, content);
  elements.transcriptList.prepend(item);
  trimList(elements.transcriptList, 24);
}

function renderDecisionHistory(items) {
  elements.decisionList.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("li");
    empty.textContent = "No decisions yet.";
    elements.decisionList.append(empty);
    return;
  }

  for (const item of [...items].reverse()) {
    const element = document.createElement("li");
    if (item.kind === "pass_span") {
      const reason = item.lastReason ?? "no action";
      element.textContent = `Passed ${item.count} time${item.count === 1 ? "" : "s"}. Last reason: ${reason}`;
    } else {
      const meta = document.createElement("span");
      const tool = document.createElement("span");
      const detail = document.createElement("span");
      meta.className = "meta";
      tool.className = "tool-name";
      meta.textContent = item.result?.status ?? "unknown";
      tool.textContent = item.call?.tool ?? "unknown tool";
      detail.textContent = ` ${compactJson(item.call?.arguments ?? {})}`;
      element.append(meta, tool, detail);
    }
    elements.decisionList.append(element);
  }
}

function transcriptionUrl() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/sessions/${encodeURIComponent(sessionId)}/transcription`;
}

function setButtons(listening) {
  elements.startButton.disabled = listening;
  elements.stopButton.disabled = !listening;
}

function setStatus(text, live) {
  elements.statusText.textContent = text;
  elements.statusDot.classList.toggle("live", live);
}

function playTone() {
  const context = ensureAudioContext();
  if (!context) return;

  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = "square";
  oscillator.frequency.setValueAtTime(440, context.currentTime);
  oscillator.frequency.exponentialRampToValueAtTime(880, context.currentTime + 0.1);
  gain.gain.setValueAtTime(0.001, context.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.18, context.currentTime + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + 0.18);
  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start();
  oscillator.stop(context.currentTime + 0.2);
}

function ensureAudioContext() {
  if (audioContext) return audioContext;
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!AudioContext) return undefined;
  audioContext = new AudioContext();
  return audioContext;
}

function speak(text) {
  if (!window.speechSynthesis) return;
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = 1.05;
  utterance.pitch = 1;
  window.speechSynthesis.speak(utterance);
}

function loadSessionId() {
  const existing = localStorage.getItem("cue.butCoach.sessionId");
  if (existing) return existing;
  const next = createSessionId();
  localStorage.setItem("cue.butCoach.sessionId", next);
  return next;
}

function createSessionId() {
  return `but-coach-${crypto.randomUUID ? crypto.randomUUID() : String(Date.now())}`;
}

function trimList(list, maxItems) {
  while (list.children.length > maxItems) {
    list.lastElementChild?.remove();
  }
}

function compactJson(value) {
  const json = JSON.stringify(value);
  if (json.length <= 120) return json;
  return `${json.slice(0, 117)}...`;
}
