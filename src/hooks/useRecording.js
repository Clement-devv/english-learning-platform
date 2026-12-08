import { ClassHandoffContext } from '../pages/classroom/ClassHandoffContext';
import { offerRecordingHandoff, takeRecordingHandoff } from '../utils/recordingHandoff';
import { useState, useRef, useCallback, useEffect, useContext } from "react";
import { useUploadQueue } from "../context/UploadQueueContext.jsx";

// A long class is saved as consecutive parts of this length. Each part is a
// complete, playable file that uploads while the class continues, so a crash
// or closed tab loses at most one part instead of the whole class.
export const RECORDING_PART_SECONDS = 8 * 60;

const newSessionId = () =>
  (crypto.randomUUID?.() || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`)
    .replace(/[^A-Za-z0-9_-]/g, "");

// options.captureThisTab — record THIS tab (the Agora classroom: video, Content,
// Whiteboard…). Chrome / Edge then offer only "Share this tab" instead of the full
// picker. Off for Google Meet / Zoom, whose meeting runs in another tab or app.
export function useRecording(bookingId, { captureThisTab = false, classFinished = false } = {}) {
  const [isRecording,    setIsRecording]    = useState(false);
  const [recSeconds,     setRecSeconds]     = useState(0);
  const [recordingError, setRecordingError] = useState(null);
  const [memoryWarning,  setMemoryWarning]  = useState(false); // true when starting a new rec while one is uploading

  const { addToQueue, hasActiveUploads } = useUploadQueue();

  // Keep uploadingRecording as a derived alias so existing classroom UI
  // that reads it still compiles — it reflects the global queue. Parts upload
  // while recording continues, so it only counts once recording has stopped
  // (otherwise the Stop button would be disabled mid-class).
  const uploadingRecording = hasActiveUploads && !isRecording;

  // Ref so startRecording can read the latest value without being recreated
  // every time an upload starts/finishes (avoids stale closure).
  const hasActiveUploadsRef = useRef(false);
  useEffect(() => { hasActiveUploadsRef.current = hasActiveUploads; }, [hasActiveUploads]);

  const handoff = useContext(ClassHandoffContext);
  const savedParts = useRef([]);
  const pendingStart = useRef(null);
  const mediaRecorderRef = useRef(null);   // recorder for the current part
  const recordStreamRef  = useRef(null);   // tab video + mixed audio, shared by all parts
  const mimeTypeRef      = useRef("video/webm");
  const sessionRef       = useRef(null);   // { id, startedAt, nextPart }
  const partTimerRef     = useRef(null);
  const tabStreamRef     = useRef(null);
  const [recordingMicMuted, setRecordingMicMuted] = useState(null);
  const toggleRecordingMic = () => {
    const tracks = micStreamRef.current?.getAudioTracks() || [];
    if (!tracks.length) return;
    const enabled = !tracks.some(track => track.enabled);
    tracks.forEach(track => { track.enabled = enabled; });
    setRecordingMicMuted(!enabled);
  };
  const micStreamRef     = useRef(null);
  const audioCtxRef      = useRef(null);
  const recTimerRef      = useRef(null);
  const stopRecordingRef = useRef(() => {}); // latest stopRecording, for the share-ended handler

  const releaseStreams = useCallback(() => {
    tabStreamRef.current?.getTracks().forEach(t => t.stop());
    micStreamRef.current?.getTracks().forEach(t => t.stop());
    audioCtxRef.current?.close().catch(() => {});
    tabStreamRef.current    = null;
    micStreamRef.current    = null;
    audioCtxRef.current     = null;
    recordStreamRef.current = null;
  }, []);

  // A part has finished — hand it to the global upload queue
  const handlePartStop = useCallback((chunks, part) => {
    // Strip codec params — some browsers fall back to text/plain when codecs are present
    const blobType = mimeTypeRef.current.split(";")[0].trim() || "video/webm";
    const blob = new Blob(chunks, { type: blobType });

    if (!bookingId) {
      console.warn("[useRecording] dropped — bookingId missing", { blobSize: blob.size });
      setRecordingError("Recording not saved: class ID missing. Please leave and rejoin.");
      return false;
    }
    if (blob.size < 1000) {
      console.warn("[useRecording] dropped — blob too small", { blobSize: blob.size, part: part.partNumber });
      // Only an empty *first* part means nothing was captured; a tiny last part
      // just means Stop was pressed right after a new part began.
      if (part.partNumber === 1) {
        setRecordingError("Recording not saved: no video data captured. Select the correct tab when prompted.");
      }
      return part.partNumber !== 1;
    }

    const ext = blobType.includes("mp4") ? ".mp4" : ".webm";
    // Hand off to the global queue — upload runs in background regardless of
    // which page the teacher navigates to next.
    const saved = new Promise(resolve => addToQueue(blob, bookingId, part.duration, ext, { ...part, onStored: resolve }));
    return saved;
  }, [bookingId, addToQueue]);

  // Start recording the next part on the shared stream. Returns the recorder.
  const startPart = useCallback(() => {
    const stream  = recordStreamRef.current;
    const session = sessionRef.current;
    if (!stream || !session) return null;

    const partNumber  = session.nextPart;
    const partStarted = Date.now();
    const chunks      = [];

    const recorder = new MediaRecorder(stream, {
      mimeType: mimeTypeRef.current,
      videoBitsPerSecond: 1_500_000,
      audioBitsPerSecond: 128_000,
    });

    let resolveSaved;
    recorder.saved = new Promise(resolve => { resolveSaved = resolve; });
    recorder.ondataavailable = e => { if (e.data.size > 0) chunks.push(e.data); };
    recorder.onstop = () => {
      const saved = handlePartStop(chunks, {
        sessionId:   session.id,
        partNumber,
        startOffset: Math.round((partStarted - session.startedAt) / 1000),
        duration:    Math.round((Date.now() - partStarted) / 1000),
      });
      Promise.resolve(saved).then(value => resolveSaved(value !== false));
      if (mediaRecorderRef.current === recorder) {
        stopRecordingRef.current();
        setRecordingError("Recording stopped unexpectedly. Check screen sharing and restart recording.");
      }
    };
    recorder.start(1000);
    savedParts.current.push(recorder.saved);
    session.nextPart += 1;
    mediaRecorderRef.current = recorder;
    return recorder;
  }, [handlePartStop]);

  // Every RECORDING_PART_SECONDS: start the next part first, then stop the
  // previous one, so there is no gap between parts.
  const schedulePartRotation = useCallback(() => {
    clearTimeout(partTimerRef.current);
    partTimerRef.current = setTimeout(() => {
      const previous = mediaRecorderRef.current;
      if (previous?.state !== "recording") return;
      try {
        startPart();
      } catch (err) {
        // Couldn't open a new part — keep the current one running instead
        console.error("[useRecording] could not start next part", err);
        mediaRecorderRef.current = previous;
        schedulePartRotation();
        return;
      }
      previous.stop();
      schedulePartRotation();
    }, RECORDING_PART_SECONDS * 1000);
  }, [startPart]);

  const startRecording = useCallback(async () => {
    // Warn if a previous recording is still uploading — two large blobs in
    // memory simultaneously increases the risk of a tab crash on low-RAM devices.
    // Use ref to get the latest value without recreating this callback.
    if (pendingStart.current || tabStreamRef.current) return;
    if (!bookingId) {
      setRecordingError("Class ID missing. Rejoin the class before recording.");
      return;
    }
    setRecordingMicMuted(null);
    const attempt = {};
    pendingStart.current = attempt;
    setRecordingError(null);
    if (hasActiveUploadsRef.current) setMemoryWarning(true);
    try {
      // 1. Capture a browser tab (video + tab audio output = the students' voices)
      //    Agora: this tab only — the classroom itself, whatever is on screen in it.
      //    Meet / Zoom: the full picker, so the teacher can choose the meeting tab.
      const tabStream = await navigator.mediaDevices.getDisplayMedia(captureThisTab
        ? {
            video: { frameRate: 15, displaySurface: "browser" },
            audio: true,
            preferCurrentTab: true,      // Chrome / Edge: "Share this tab" only
            selfBrowserSurface: "include",
            surfaceSwitching: "exclude",
            monitorTypeSurfaces: "exclude", // no whole-screen option
            systemAudio: "exclude",
          }
        : { video: { frameRate: 15 }, audio: true });
      if (pendingStart.current !== attempt) {
        tabStream.getTracks().forEach(track => track.stop());
        return;
      }
      tabStreamRef.current = tabStream;

      // Browsers without "this tab" support still show a picker — never record a
      // window or the whole screen for an in-app class
      if (captureThisTab && tabStream.getVideoTracks()[0]?.getSettings?.().displaySurface
          && tabStream.getVideoTracks()[0].getSettings().displaySurface !== "browser") {
        tabStream.getTracks().forEach(t => t.stop());
        tabStreamRef.current = null;
        setRecordingError("Please choose this classroom tab (not a window or the whole screen) so the class itself is recorded.");
        return;
      }

      // 2. Mix in the teacher's microphone so both voices end up in the recording
      const audioCtx   = new AudioContext();
      audioCtxRef.current = audioCtx;
      const destination = audioCtx.createMediaStreamDestination();

      // Tab audio (student's voice played back through the browser)
      const tabAudioTracks = tabStream.getAudioTracks();
      if (tabAudioTracks.length > 0) {
        const tabSource = audioCtx.createMediaStreamSource(new MediaStream(tabAudioTracks));
        tabSource.connect(destination);
      }

      // Microphone (teacher's voice) — optional, continue without if denied
      try {
        const micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        if (pendingStart.current !== attempt) {
          micStream.getTracks().forEach(track => track.stop());
          return;
        }
        micStreamRef.current = micStream;
        const micSource = audioCtx.createMediaStreamSource(micStream);
        micSource.connect(destination);
        setRecordingMicMuted(false);
      } catch (_) {
        // Microphone access denied or unavailable — record without it
      }

      if (pendingStart.current !== attempt) return;
      if (tabStream.getVideoTracks()[0]?.readyState !== 'live') throw new Error("Screen sharing ended before recording started.");

      // 3. Build the recording stream: tab video + mixed audio
      recordStreamRef.current = new MediaStream([
        ...tabStream.getVideoTracks(),
        ...destination.stream.getAudioTracks(),
      ]);

      const mime = ["video/webm;codecs=vp8,opus", "video/webm", "video/mp4"]
        .find(type => MediaRecorder.isTypeSupported(type));
      if (!mime) throw new Error("This browser cannot record a supported video format.");
      mimeTypeRef.current = mime;

      // 4. Record in parts: part 1 starts now, a new part every RECORDING_PART_SECONDS
      sessionRef.current = { id: newSessionId(), startedAt: Date.now(), nextPart: 1 };
      startPart();
      schedulePartRotation();

      // If teacher stops tab-share from the browser bar, stop recording too
      tabStream.getVideoTracks()[0].onended = () => stopRecordingRef.current();

      setIsRecording(true);
      setRecSeconds(0);
      recTimerRef.current = setInterval(() => setRecSeconds(s => s + 1), 1000);
    } catch (err) {
      if (pendingStart.current !== attempt) return;
      setRecordingError(err.name === "NotAllowedError" ? "Screen sharing was not started." : err.message || "Unable to start recording.");
      if (err.name !== "NotAllowedError") {
        console.error("Recording start error:", err);
      }
      clearTimeout(partTimerRef.current);
      releaseStreams();
    } finally {
      if (pendingStart.current === attempt) pendingStart.current = null;
    }
  }, [bookingId, startPart, schedulePartRotation, releaseStreams, captureThisTab]);

  const finishRecording = useCallback((keepCapture) => {
    clearInterval(recTimerRef.current);
    clearTimeout(partTimerRef.current);
    setIsRecording(false);
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    sessionRef.current = null;
    if (recorder?.state === "recording") {
      // Release the capture only after the last part has flushed its data
      if (!keepCapture) recorder.addEventListener("stop", releaseStreams, { once: true });
      recorder.stop();
    } else if (!keepCapture) {
      releaseStreams();
    }
  }, [releaseStreams]);

  const stopRecording = useCallback(() => finishRecording(false), [finishRecording]);
  const keepSharedTab = Boolean(handoff?.keepCapture);
  useEffect(() => {
    if (!classFinished) return;
    const starting = Boolean(pendingStart.current);
    pendingStart.current = null;
    finishRecording(keepSharedTab && !starting);
  }, [classFinished, keepSharedTab, finishRecording]);

  const startExistingCapture = useCallback((capture) => {
    tabStreamRef.current = capture.tabStream;
    micStreamRef.current = capture.micStream;
    const tracks = capture.micStream?.getAudioTracks() || [];
    setRecordingMicMuted(tracks.length ? !tracks.some(track => track.enabled) : null);
    audioCtxRef.current = capture.audioContext;
    recordStreamRef.current = capture.recordStream;
    mimeTypeRef.current = capture.mimeType;
    try {
      if (capture.tabStream.getVideoTracks()[0]?.readyState !== 'live') throw new Error('Screen sharing ended. Select the meeting tab again.');
      sessionRef.current = { id: newSessionId(), startedAt: Date.now(), nextPart: 1 };
      startPart(); schedulePartRotation();
      capture.tabStream.getVideoTracks()[0].onended = () => stopRecordingRef.current();
      setRecSeconds(0); setIsRecording(true);
      recTimerRef.current = setInterval(() => setRecSeconds(n => n + 1), 1000);
    } catch (error) {
      releaseStreams(); setRecordingError(error.message);
    }
  }, [startPart, schedulePartRotation, releaseStreams]);

  const prepareHandoff = useCallback(async (nextBookingId, keepCapture) => {
    if (keepCapture && !recordStreamRef.current) throw new Error('Screen sharing has ended. Uncheck Keep shared tab, then select a recording tab in the next class.');
    if (pendingStart.current) throw new Error('Finish selecting the recording tab before switching classes.');
    clearInterval(recTimerRef.current); clearTimeout(partTimerRef.current);
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    setIsRecording(false);
    if (recorder?.state === 'recording') {
      await new Promise(resolve => { recorder.addEventListener('stop', resolve, { once: true }); recorder.stop(); });
      await recorder.saved;
    }
    const stored = await Promise.all(savedParts.current);
    if (stored.some(value => value === false)) {
      releaseStreams();
      throw new Error('The recording could not be saved locally. Stay on this page until its upload finishes; do not close or refresh.');
    }
    if (keepCapture && recordStreamRef.current && tabStreamRef.current?.getVideoTracks()[0]?.readyState === 'live') {
      const capture = { tabStream: tabStreamRef.current, micStream: micStreamRef.current,
        audioContext: audioCtxRef.current, recordStream: recordStreamRef.current, mimeType: mimeTypeRef.current };
      capture.tabStream.getVideoTracks()[0].onended = null;
      offerRecordingHandoff(nextBookingId, capture);
      tabStreamRef.current = micStreamRef.current = audioCtxRef.current = recordStreamRef.current = null;
    } else releaseStreams();
    sessionRef.current = null;
  }, [releaseStreams]);

  useEffect(() => {
    if (!handoff) return;
    const control = { prepareHandoff };
    handoff.recorder.current = control;
    // Keep the finalization handle until the frame leaves, including when the video UI unmounts at completion.
  }, [handoff, prepareHandoff]);

  useEffect(() => {
    if (classFinished) return;
    // Defer adoption so StrictMode's rehearsal cleanup cannot consume the capture.
    const timer = setTimeout(() => {
      const capture = takeRecordingHandoff(bookingId);
      if (capture) startExistingCapture(capture);
    }, 0);
    return () => clearTimeout(timer);
  }, [bookingId, startExistingCapture, classFinished]);

  useEffect(() => { stopRecordingRef.current = stopRecording; }, [stopRecording]);

  useEffect(() => {
    return () => {
      pendingStart.current = null;
      clearTimeout(partTimerRef.current);
      clearInterval(recTimerRef.current);
      // Stopping still fires onstop, so the last part is queued for upload
      if (mediaRecorderRef.current?.state === "recording") mediaRecorderRef.current.stop();
      mediaRecorderRef.current = null;
      sessionRef.current = null;
      releaseStreams();
    };
  }, [releaseStreams]);

  const formatRecTime = (s) =>
    `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;

  return {
    recordingMicMuted, toggleRecordingMic,
    isRecording,
    uploadingRecording,
    recSeconds,
    recordingError,
    memoryWarning,
    setRecordingError,
    setMemoryWarning,
    startRecording,
    stopRecording,
    formatRecTime,
  };
}
