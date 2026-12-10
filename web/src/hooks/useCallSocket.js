import { useCallback, useEffect, useRef, useState } from "react";
import { startCallMessage, textTurnMessage, endCallMessage } from "../ws-protocol.js";
import { float32ToPcm16 } from "../audioEncoding.js";

/**
 * Owns the WS connection to /ws/call, the mic + client-side VAD
 * (@ricky0123/vad-web), and sequential playback of the agent's synthesized
 * voice. Components stay presentation-only — this is the one place that
 * speaks the WS protocol and the Web Audio/mic APIs.
 */
export function useCallSocket() {
  const wsRef = useRef(null);
  const vadRef = useRef(null);
  const audioElRef = useRef(null);
  const audioQueueRef = useRef([]);
  const playingRef = useRef(false);
  // Texts shown optimistically by sendTextTurn, awaiting the server's own "retailer" transcript
  // echo for that same turn — so the echo doesn't appear a second time once the round trip completes.
  const pendingTextEchoRef = useRef([]);

  const [status, setStatus] = useState("idle"); // idle | connecting | active | ended
  const [micStatus, setMicStatus] = useState("off"); // off | starting | listening
  const [callId, setCallId] = useState(null);
  const [retailerProfile, setRetailerProfile] = useState(null);
  const [orderState, setOrderState] = useState(null);
  const [transcript, setTranscript] = useState([]);
  const [latency, setLatency] = useState(null); // {totalMs, sttMs, llmMs, ttsMs}
  const [escalation, setEscalation] = useState(null);
  const [error, setError] = useState(null);

  const playNextInQueue = useCallback(() => {
    const next = audioQueueRef.current.shift();
    if (!next) {
      playingRef.current = false;
      return;
    }
    playingRef.current = true;
    const url = URL.createObjectURL(new Blob([next], { type: "audio/wav" }));
    audioElRef.current.src = url;
    audioElRef.current.play().catch(() => {});
  }, []);

  useEffect(() => {
    const audioEl = new Audio();
    audioEl.onended = playNextInQueue;
    audioElRef.current = audioEl;
    return () => {
      wsRef.current?.close();
      vadRef.current?.destroy?.();
    };
  }, [playNextInQueue]);

  const enqueueAudio = useCallback(
    (arrayBuffer) => {
      audioQueueRef.current.push(arrayBuffer);
      if (!playingRef.current) playNextInQueue();
    },
    [playNextInQueue]
  );

  const startCall = useCallback(
    (retailerId) => {
      setStatus("connecting");
      setTranscript([]);
      setEscalation(null);
      setError(null);
      pendingTextEchoRef.current = [];

      const proto = window.location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${proto}://${window.location.host}/ws/call`);
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.onopen = () => ws.send(JSON.stringify(startCallMessage(retailerId)));

      ws.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) {
          enqueueAudio(event.data);
          return;
        }
        const msg = JSON.parse(event.data);
        switch (msg.type) {
          case "call_started":
            setCallId(msg.callId);
            setRetailerProfile(msg.retailerProfile);
            setOrderState(msg.orderState);
            setStatus("active");
            break;
          case "transcript": {
            // If this is the server's echo of a turn we already showed optimistically in
            // sendTextTurn, drop it instead of appending a second, delayed copy of the same line.
            const pending = pendingTextEchoRef.current;
            const echoIndex = msg.role === "retailer" ? pending.indexOf(msg.text) : -1;
            if (echoIndex !== -1) {
              pending.splice(echoIndex, 1);
              break;
            }
            setTranscript((t) => [...t, { role: msg.role, text: msg.text, tier: msg.tier }]);
            break;
          }
          case "order_state":
            setOrderState(msg.orderState);
            break;
          case "latency":
            setLatency(msg);
            break;
          case "call_ended":
            setEscalation(msg.reason);
            setStatus("ended");
            break;
          // A business-logic event (do-not-call noted, escalated to a human, a forced
          // escalation after a provider/tool failure) that does NOT end the call — the retailer
          // may still have more to ask, and the connection only actually closes on call_ended
          // (explicit end_call or a disconnect). Shows the same banner, keeps the call active.
          case "notice":
            setEscalation(msg.reason);
            break;
          case "error":
            setError(msg.message);
            break;
          default:
            break;
        }
      };

      ws.onerror = () => setError("connection_error");
      ws.onclose = () => setStatus((s) => (s === "ended" ? s : "ended"));
    },
    [enqueueAudio]
  );

  const sendTextTurn = useCallback((text) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      // Show it immediately — handleTurn's full round trip can take several seconds, and waiting
      // for the server to echo it back (alongside the agent's reply) made typed turns feel like
      // nothing happened on Enter.
      pendingTextEchoRef.current.push(text);
      setTranscript((t) => [...t, { role: "retailer", text, tier: null }]);
      wsRef.current.send(JSON.stringify(textTurnMessage(text)));
    }
  }, []);

  const stopListening = useCallback(() => {
    vadRef.current?.pause?.();
    vadRef.current?.destroy?.();
    vadRef.current = null;
    setMicStatus("off");
  }, []);

  /** Lazy-loaded so the VAD/ONNX WASM bundle is never fetched unless the demo actually uses the mic. */
  const startListening = useCallback(async () => {
    if (vadRef.current) return;
    setMicStatus("starting");
    try {
      const { MicVAD } = await import("@ricky0123/vad-web");
      const vad = await MicVAD.new({
        // vad-web's own worklet + ONNX model are fetched as plain binary/worker
        // files, so they're served locally from public/vad/ with no issue.
        // onnxruntime-web's wasm runtime is different: it loads its .mjs glue file
        // via a genuine `import()` at runtime, and Vite's dev server refuses to
        // serve *any* .mjs/.js under public/ through an import ("This file is in
        // /public and will be copied as-is... should not be imported from source
        // code") — that's a dev-server rule, not something onnxWASMBasePath can
        // route around locally. Pointing it at a CDN build of the exact installed
        // onnxruntime-web version sidesteps Vite's dev server for that request
        // entirely (see vite.config.js for why vad-web/onnxruntime-web themselves
        // must NOT be excluded from pre-bundling).
        baseAssetPath: "/vad/",
        onnxWASMBasePath: "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/",
        onSpeechEnd: (audioFloat32) => {
          if (wsRef.current?.readyState === WebSocket.OPEN) {
            wsRef.current.send(float32ToPcm16(audioFloat32));
          }
        },
      });
      vadRef.current = vad;
      vad.start();
      setMicStatus("listening");
    } catch (err) {
      setError(`mic_error: ${err.message}`);
      setMicStatus("off");
    }
  }, []);

  const endCall = useCallback(() => {
    stopListening();
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(endCallMessage()));
    }
    wsRef.current?.close();
  }, [stopListening]);

  return {
    status,
    micStatus,
    callId,
    retailerProfile,
    orderState,
    transcript,
    latency,
    escalation,
    error,
    startCall,
    sendTextTurn,
    startListening,
    stopListening,
    endCall,
  };
}
