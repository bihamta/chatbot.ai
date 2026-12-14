const $ = (id) => document.getElementById(id);

const API_BASE = 'https://915sb0z4hl.execute-api.us-east-2.amazonaws.com';
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const LOG_TAIL = 18;
const CLOSE_WAIT_MS = 10_000;
const MAX_SESSION_MS = 600_000;
const STARTUP_WAIT_MS = 20_000;
const ICE_WAIT_MS = 10_000;
const BACKUP_URL_TTL_MS = 1000;

const AUDIO_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/ogg;codecs=opus',
  'audio/mp4',
];

let peer;
let dataChannel;
let mic;
let run;
let uploadToken;
let sessionEndsAt;
let countdownInterval;
// Set only after session.started. The startup watchdog checks this timer.
let sessionTimer;
let saving = false;
let canRetryUpload = false;
const recordings = new Map();
const uploadedTracks = new Set();

const recorders = [];
const allEvents = [];
const transcriptFragments = [];
const transcriptEventIds = new Set();

let closing = false;
let finishing = false;
let closed = false;
let failed = false;
let timeoutId;

function setStatus(message) {
  $('status').textContent = message;
}

function log(type, detail = {}) {
  const row = {
    type,
    browser_monotonic_ms: performance.now(),
    browser_time_origin_ms: performance.timeOrigin,
    wall_time: new Date().toISOString(),
    detail,
  };
  allEvents.push(row);

  $('log').textContent = allEvents
    .slice(-LOG_TAIL)
    .map((event) => `${event.browser_monotonic_ms.toFixed(1)} ${event.type}`)
    .join('\n');
}
async function post(path, data, token) {
  const send = () => fetch(API_BASE + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(35_000),
  });

  let response = await send();

  if (
    path === '/recordings/upload' &&
    [500, 502, 503, 504].includes(response.status)
  ) {
    setStatus('Retrying upload permission…');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    response = await send();
  }

  const result = await response.json().catch(() => null);

  if (!response.ok) {
    throw Error(result?.error || `Request failed (HTTP ${response.status}).`);
  }

  if (!result) {
    throw Error('The server returned an unreadable response.');
  }

  return result;
}

function record(stream, name) {
  if (recorders.some((track) => track.name === name)) return;
  const mime = AUDIO_MIME_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
  if (!mime) throw Error('No supported audio recorder. Try Chrome.');

  const recorder = new MediaRecorder(stream, { mimeType: mime });
  const chunks = [];
  const contentType = mime.split(';')[0];
  const collected = new Promise((resolve) => {
    recorder.addEventListener('stop', () => {
      resolve(new Blob(chunks, { type: contentType }));
    }, { once: true });
  });
  recorder.addEventListener('dataavailable', ({ data }) => {
    if (data.size) chunks.push(data);
  });
  recorder.addEventListener('error', () => {
    failed = true;
    log('recorder.error', { name });
  });
  recorder.start();
  recorders.push({ name, recorder, collected });
  log('recorder.started', { name, mime, settings: stream.getAudioTracks()[0].getSettings() });
}

async function uploadRecordings() {
  if (saving) return;
  saving = true;
  $('start').disabled = true;
  setStatus('Uploading recordings…');

  try {
    const pendingTracks = [...recordings].filter(([name]) => !uploadedTracks.has(name));
    const tracks = Object.fromEntries(pendingTracks.map(([name, blob]) => [name, blob.type]));
    const { uploads } = await post('/recordings/upload', { run, tracks }, uploadToken);
    const results = await Promise.allSettled(pendingTracks.map(async ([name, blob]) => {
      const upload = uploads[name];
      const form = new FormData();
      for (const [field, value] of Object.entries(upload.fields)) form.append(field, value);
      form.append('file', blob);
      const response = await fetch(upload.url, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok) throw Error(`S3 returned HTTP ${response.status}.`);
      uploadedTracks.add(name);
      recordings.delete(name);
    }));
    const errors = results.filter((result) => result.status === 'rejected');
    if (errors.length) throw Error(errors[0].reason.message);

    canRetryUpload = false;
    uploadToken = undefined;
    const audioCount = Number(uploadedTracks.has('participant')) + Number(uploadedTracks.has('chatbot'));
    const closure = closed ? 'Session close confirmed.' : 'Session close unconfirmed.';
    const recordingStatus = audioCount === 2 && !failed
      ? 'Both recordings saved to S3.'
      : `Incomplete recording. ${audioCount} audio file(s) saved to S3.`;
    const transcriptStatus = uploadedTracks.has('transcript')
      ? 'Transcript saved to S3.'
      : 'No transcript was received.';
    setStatus(`${recordingStatus} ${transcriptStatus} ${closure}`);
  } catch (err) {
    canRetryUpload = true;
    setStatus(`Upload failed: ${err.message} Keep this tab open and click Retry audio upload.`);
  } finally {
    saving = false;
    $('start').textContent = canRetryUpload ? 'Retry audio upload' : 'Reload for next run';
    $('start').disabled = false;
  }
}

function appendTranscript(event) {
  const isDelta = event.type === 'session.input_transcript.delta'
    || event.type === 'session.output_transcript.delta';
  if (!isDelta || typeof event.delta !== 'string' || !event.delta) return;
  if (typeof event.event_id === 'string' && event.event_id) {
    if (transcriptEventIds.has(event.event_id)) return;
    transcriptEventIds.add(event.event_id);
  }

  const speaker = event.type === 'session.input_transcript.delta' ? 'Participant' : 'Chatbot';
  transcriptFragments.push({
    speaker,
    text: event.delta,
    startMs: Number.isFinite(event.start_ms)
      ? event.start_ms
      : (transcriptFragments.at(-1)?.startMs ?? 0),
  });

}

function buildTranscript() {
  // Use the session timeline because transcript fragments can arrive out of order.
  const ordered = [...transcriptFragments].sort((a, b) => a.startMs - b.startMs);
  const turns = [];
  for (const fragment of ordered) {
    const previous = turns.at(-1);
    if (previous?.speaker === fragment.speaker) {
      previous.text += fragment.text;
    } else {
      turns.push({ speaker: fragment.speaker, text: fragment.text });
    }
  }
  return turns
    .filter(({ text }) => text.trim())
    .map(({ speaker, text }) => `${speaker}: ${text.trim()}\n`)
    .join('');
}

function onRemoteTrack(event) {
  try {
    const stream = new MediaStream([event.track]);
    record(stream, 'chatbot');
    const audio = $('audio');
    audio.srcObject = stream;
    audio.play().catch((err) => {
      log('playback.blocked', { message: err.message });
      setStatus('Press Play on the audio controls.');
    });
  } catch (err) {
    failed = true;
    log('audio.error', { message: err.message });
    stop();
  }
}

function onConnectionState() {
  log('webrtc.state', { state: peer.connectionState });
  if (peer.connectionState === 'failed') finish('connection_failed');
}
function showSessionCountdown() {
  const display = $('session-countdown');
  clearInterval(countdownInterval);
  if (!display || !Number.isFinite(sessionEndsAt)) return;
  display.hidden = false;

  function update() {
    const total = Math.max(0, Math.ceil((sessionEndsAt - Date.now()) / 1000));
    const minutes = String(Math.floor(total / 60)).padStart(2, '0');
    const seconds = String(total % 60).padStart(2, '0');
    display.textContent = `Time left ${minutes}:${seconds}`;
  }

  update();
  countdownInterval = setInterval(update, 250);
}

function hideSessionCountdown() {
  clearInterval(countdownInterval);
  const display = $('session-countdown');
  if (display) display.hidden = true;
}

function onDataMessage({ data }) {
  let event;
  try {
    event = JSON.parse(data);
  } catch {
    log('api.non_json', { data });
    return;
  }

  log('api.event', event);
  appendTranscript(event);

  if (event.type === 'session.started') {
    setStatus('Connected. Speak when ready.');
    $('stop').disabled = false;
    $('marker').disabled = false;
    log('trigger.simulated', {
      code: 1,
      meaning: 'session.started event received; not acoustic onset',
      physical_ttl: false,
    });
    if (!sessionTimer) {
      const remaining = sessionEndsAt - Date.now();
      sessionTimer = setTimeout(stop, Math.max(0, Math.min(remaining, MAX_SESSION_MS)));
    }
    showSessionCountdown();
  }
  if (event.type === 'session.closed') {
    closed = true;
    finish('api_session_closed');
  }
  if (event.type === 'error') {
    setStatus(`API error: ${JSON.stringify(event.error || event)}`);
  }
}

function onDataChannelClose() {
  if (!closed && !finishing) finish('event_channel_closed');
}

function waitForIceGathering(connection) {
  return new Promise((resolve, reject) => {
    if (connection.iceGatheringState === 'complete') {
      resolve();
      return;
    }

    const deadline = setTimeout(() => {
      connection.removeEventListener('icegatheringstatechange', check);
      reject(Error('ICE gathering timed out'));
    }, ICE_WAIT_MS);

    function check() {
      if (connection.iceGatheringState !== 'complete') return;
      clearTimeout(deadline);
      connection.removeEventListener('icegatheringstatechange', check);
      resolve();
    }

    connection.addEventListener('icegatheringstatechange', check);
    check();
  });
}

async function finish(reason) {
  if (finishing) return;
  finishing = true;
  clearTimeout(timeoutId);
  clearTimeout(sessionTimer);
  hideSessionCountdown();
  $('stop').disabled = true;
  $('marker').disabled = true;
  log('local.session.finished', { reason, final_usage_confirmed: closed });

  // Stop recorders before closing their source tracks, and wait for final data chunks.
  await Promise.all(recorders.map(async ({ name, recorder, collected }) => {
    if (recorder.state !== 'inactive') recorder.stop();
    const blob = await collected;
    if (blob.size > MAX_AUDIO_BYTES) {
      failed = true;
      log('recording.too_large', { name, bytes: blob.size });
    } else if (blob.size) {
      recordings.set(name, blob);
    }
  }));

  mic?.getTracks().forEach((track) => track.stop());
  dataChannel?.close();
  peer?.close();
  $('audio').srcObject = null;

  $('backup').disabled = false;
  const transcript = buildTranscript();
  if (transcript) recordings.set('transcript', new Blob([transcript], { type: 'text/plain' }));
  if (reason !== 'startup_failed' && recordings.size) {
    await uploadRecordings();
  } else {
    uploadToken = undefined;
    setStatus('Stopped. No audio uploaded for this run.');
    $('start').textContent = 'Reload for next run';
    $('start').disabled = false;
  }
}

function stop() {
  if (closing || finishing) return;
  closing = true;
  $('stop').disabled = true;
  log('local.close.requested');

  if (dataChannel?.readyState === 'open') {
    dataChannel.send(JSON.stringify({ type: 'session.close' }));
    setStatus('Closing API session…');
    timeoutId = setTimeout(() => finish('close_timeout'), CLOSE_WAIT_MS);
    return;
  }
  finish('no_open_event_channel');
}

async function start() {
  if (canRetryUpload) {
    await uploadRecordings();
    return;
  }
  if (run || finishing) {
    location.reload();
    return;
  }
  if (!$('consent').checked) {
    setStatus('Check the recording box first.');
    return;
  }

  const tokenInput = $('pilot-token');
  const invite = tokenInput.value.trim();
  if (!invite) {
    setStatus('A participant invite code is required.');
    return;
  }

  tokenInput.value = '';
  $('start').disabled = true;
  setStatus('Connecting…');

  try {
    if (!window.MediaRecorder) {
      throw Error('Use a browser supporting MediaRecorder, such as current Chrome.');
    }

    $('backup').disabled = false;

    mic = await navigator.mediaDevices.getUserMedia({ audio: true });
    record(mic, 'participant');

    peer = new RTCPeerConnection();
    peer.addEventListener('track', onRemoteTrack);
    for (const track of mic.getAudioTracks()) peer.addTrack(track, mic);
    peer.addEventListener('connectionstatechange', onConnectionState);

    dataChannel = peer.createDataChannel('oai-events');
    dataChannel.addEventListener('message', onDataMessage);
    dataChannel.addEventListener('close', onDataChannelClose);

    await peer.setLocalDescription(await peer.createOffer());
    await waitForIceGathering(peer);

    log('api.session.requested');
    const result = await post('/session', { sdp: peer.localDescription.sdp }, invite);
    if (typeof result.run !== 'string' || typeof result.upload_token !== 'string'
        || !Number.isFinite(result.session_ends_at)) {
      throw Error('The session API did not return a run or its upload permission.');
    }
    run = result.run;
    uploadToken = result.upload_token;
    sessionEndsAt = result.session_ends_at * 1000;
    $('location').textContent = `Run ID ${run}`;
    log('api.session.created', { id: result.session.id, run });
    await peer.setRemoteDescription({ type: 'answer', sdp: result.transport.sdp });

    $('stop').disabled = false;
    timeoutId = setTimeout(() => {
      if (!sessionTimer) {
        log('startup.timeout');
        stop();
      }
    }, STARTUP_WAIT_MS);
  } catch (err) {
    failed = true;
    log('startup.error', { message: err.message });
    await finish('startup_failed');
    setStatus(err.message);
  }
}

function markManualTrigger() {
  log('trigger.simulated', { code: 7, meaning: 'manual test', physical_ttl: false });
}

function downloadBackup() {
  const body = allEvents.map((event) => JSON.stringify(event)).join('\n');
  const url = URL.createObjectURL(new Blob([body], { type: 'application/x-ndjson' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${run || 'pilot'}-events.jsonl`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), BACKUP_URL_TTL_MS);
}

function warnIfUnsaved(event) {
  if ((run && !finishing) || saving || canRetryUpload) {
    event.preventDefault();
    event.returnValue = 'Stop and save first.';
  }
}

$('start').onclick = start;
$('stop').onclick = stop;
$('marker').onclick = markManualTrigger;
$('backup').onclick = downloadBackup;
window.addEventListener('beforeunload', warnIfUnsaved);
