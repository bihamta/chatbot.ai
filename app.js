const $ = (id) => document.getElementById(id);

const LOG_TAIL = 18;
const FLUSH_EVERY_MS = 1000;
const FLUSH_POLL_MS = 30;
const AUDIO_SLICE_MS = 1000;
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

const recorders = [];
const allEvents = [];
const pending = [];
const audioJobs = [];
const transcripts = new Map();

let flushing = false;
let closing = false;
let finishing = false;
let closed = false;
let failed = false;
let timeoutId;
// Set only after session.started. The startup watchdog treats a missing timer as "never started."
let sessionTimer;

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
  pending.push(row);

  $('log').textContent = allEvents
    .slice(-LOG_TAIL)
    .map((event) => `${event.browser_monotonic_ms.toFixed(1)} ${event.type}`)
    .join('\n');
}

async function post(path, data, binary = false) {
  const res = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': binary ? 'application/octet-stream' : 'application/json',
    },
    body: binary ? data : JSON.stringify(data),
  });
  const result = await res.json();
  if (!res.ok) throw Error(result.error || `HTTP ${res.status}`);
  return result;
}

async function flush() {
  // if (flushing || !run || !pending.length) return;

  // flushing = true;
  // const batch = pending.splice(0);
  // try {
  //   await post(`/api/run/${run}/events`, batch);
  // } catch (err) {
  //   pending.unshift(...batch);
  //   failed = true;
  //   setStatus(`Log save failed: ${err.message}. Use event backup.`);
  // } finally {
  //   flushing = false;
  // }
}

function fileExtension(mime) {
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('ogg')) return 'ogg';
  return 'mp4';
}

function record(stream, name) {
  const mime = AUDIO_MIME_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
  if (!mime) throw Error('No supported audio recorder; use current Chrome.');

  const ext = fileExtension(mime);
  const rec = new MediaRecorder(stream, { mimeType: mime });
  let sequence = 0;
  let job = Promise.resolve();

  rec.addEventListener('dataavailable', (event) => {
    if (!event.data.size) return;

    const seq = sequence++;
    job = job.then(() => post(`/api/run/${run}/audio/${name}/${seq}/${ext}`, event.data, true));
    // Observe rejections immediately; retain the rejecting chain for final validation.
    job.catch((err) => {
      failed = true;
      setStatus(`Audio save failed: ${err.message}. Stop and inspect recordings.`);
    });
    audioJobs.push(job);
  });

  rec.addEventListener('error', () => {
    failed = true;
    log('recorder.error', { name });
  });

  rec.start(AUDIO_SLICE_MS);
  recorders.push(rec);
  log('recorder.started', {
    name,
    mime,
    settings: stream.getAudioTracks()[0].getSettings(),
    timing: 'Independent recorder start; not a MEG/acoustic timestamp',
  });
}

function appendTranscript(event) {
  const isDelta = event.type === 'session.input_transcript.delta'
    || event.type === 'session.output_transcript.delta';
  if (!isDelta) return;

  const speaker = event.type.includes('input_') ? 'Participant' : 'Chatbot';
  let paragraph = transcripts.get(speaker);
  if (!paragraph) {
    paragraph = document.createElement('p');
    paragraph.textContent = `${speaker}: `;
    transcripts.set(speaker, paragraph);
    $('transcript').append(paragraph);
  }
  paragraph.textContent += event.delta || '';
}

function onRemoteTrack(event) {
  try {
    const stream = new MediaStream([event.track]);
    // record(stream, 'chatbot'); # removed for voice only pilot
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
    sessionTimer = setTimeout(stop, MAX_SESSION_MS);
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
  $('stop').disabled = true;
  $('marker').disabled = true;
  log('local.session.finished', { reason, final_usage_confirmed: closed });

  // Stop recorders before closing their source tracks, and wait for final data chunks.
  await Promise.all(recorders.map((rec) => new Promise((resolve) => {
    if (rec.state === 'inactive') {
      resolve();
      return;
    }
    rec.addEventListener('stop', resolve, { once: true });
    rec.stop();
  })));

  mic?.getTracks().forEach((track) => track.stop());
  dataChannel?.close();
  peer?.close();
  $('audio').srcObject = null;

  const saves = await Promise.allSettled(audioJobs);
  if (saves.some((result) => result.status === 'rejected')) failed = true;

  while (flushing) {
    await new Promise((resolve) => setTimeout(resolve, FLUSH_POLL_MS));
  }
  await flush();

  setStatus(failed
    ? 'Stopped with save errors. Inspect recordings and download event backup.'
    : closed
      ? 'Stopped and saved. Final API close confirmed.'
      : 'Stopped and saved locally. Final API close NOT confirmed.');
  $('backup').disabled = false;
  // Reload is deliberate: avoids mixing runs and events after partially failed startup.
  $('start').textContent = 'Reload for next run';
  $('start').disabled = false;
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
  if (run) {
    location.reload();
    return;
  }
  if (!$('consent').checked) {
    setStatus('Check the recording box first.');
    return;
  }

  $('start').disabled = true;
  setStatus('Connecting…');

  try {
    // if (!window.MediaRecorder) {
    //   throw Error('Use a browser supporting MediaRecorder, such as current Chrome.');
    // }

    // run = (await post('/api/run', {})).run;
    const pilotToken = window.prompt('Enter your pilot token')?.trim();
    if (!pilotToken) throw Error('A pilot token is required.');
    
    run = crypto.randomUUID();
    $('location').textContent = `Voice only pilot`;
    $('backup').disabled = false;
    log('local.run.created', { run });

    mic = await navigator.mediaDevices.getUserMedia({ audio: true });
    // record(mic, 'participant'); # removed for voice only pilot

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
    // const result = await post( `/api/run/${run}/session`, {
    //   sdp: peer.localDescription.sdp,
    // });
    const response = await fetch(
      'https://915sb0z4hl.execute-api.us-east-2.amazonaws.com/session',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pilotToken}`,
        },
        body: JSON.stringify({ sdp: peer.localDescription.sdp }),
      }
    );
    const result = await response.json();
    if (!response.ok) {
      throw Error(result.error || `Session request failed (${response.status})`);
    }
    log('api.session.created', { id: result.session.id });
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
  if (run && !finishing) {
    event.preventDefault();
    event.returnValue = 'Stop and save first.';
  }
}

$('start').onclick = start;
$('stop').onclick = stop;
$('marker').onclick = markManualTrigger;
$('backup').onclick = downloadBackup;
window.addEventListener('beforeunload', warnIfUnsaved);
setInterval(flush, FLUSH_EVERY_MS);
