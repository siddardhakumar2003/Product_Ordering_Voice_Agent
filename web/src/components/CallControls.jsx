import { useState } from "react";
import RetailerSelector from "./RetailerSelector.jsx";

const MIC_LABEL = { off: "🎤 Start Listening", starting: "Starting mic…", listening: "🔴 Stop Listening" };

/**
 * Start/End call, the mic toggle (client-side VAD finds utterance boundaries —
 * see hooks/useCallSocket.js), and the text-box fallback. The fallback stays
 * on: it's how business logic got exercised before voice existed, and it
 * remains a live-demo safety net if the mic/VAD has trouble.
 */
export default function CallControls({ status, micStatus, onStartCall, onSendText, onStartListening, onStopListening, onEndCall }) {
  const [retailerId, setRetailerId] = useState("");
  const [text, setText] = useState("");

  const isActive = status === "active";

  const submitText = () => {
    if (!text.trim()) return;
    onSendText(text.trim());
    setText("");
  };

  const toggleMic = () => {
    if (micStatus === "listening") onStopListening();
    else if (micStatus === "off") onStartListening();
  };

  return (
    <div className="call-controls">
      <RetailerSelector value={retailerId} onChange={setRetailerId} disabled={isActive || status === "connecting"} />

      <div className="call-controls__buttons">
        <button disabled={!retailerId || isActive || status === "connecting"} onClick={() => onStartCall(retailerId)}>
          Start Call
        </button>
        <button disabled={!isActive || micStatus === "starting"} onClick={toggleMic} className={micStatus === "listening" ? "mic-active" : ""}>
          {MIC_LABEL[micStatus]}
        </button>
        <button disabled={!isActive} onClick={onEndCall}>
          End Call
        </button>
      </div>

      <div className="call-controls__text-turn">
        <input
          type="text"
          placeholder="Type what the retailer says…"
          value={text}
          disabled={!isActive}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && submitText()}
        />
        <button disabled={!isActive || !text.trim()} onClick={submitText}>
          Send
        </button>
      </div>
    </div>
  );
}
