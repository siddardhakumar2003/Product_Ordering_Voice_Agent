/** Each turn tagged with which model tier (or deterministic short-circuit) handled it — makes routing visible. */
export default function TranscriptPanel({ transcript }) {
  return (
    <div className="transcript-panel">
      <h3>Transcript</h3>
      <ul>
        {transcript.map((turn, i) => (
          <li key={i} className={`turn turn--${turn.role}`}>
            <span className="turn__role">{turn.role === "retailer" ? "Retailer" : "Agent"}:</span>{" "}
            <span className="turn__text">{turn.text}</span>
            {turn.tier && <span className="turn__tier">[{turn.tier}]</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
