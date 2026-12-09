export default function LatencyReadout({ latency }) {
  if (!latency) return null;
  const { totalMs, sttMs, llmMs, ttsMs } = latency;

  return (
    <div className="latency-readout">
      Last turn: <strong>{totalMs} ms</strong>
      {(sttMs != null || llmMs != null || ttsMs != null) && (
        <span className="latency-readout__breakdown">
          {sttMs != null && ` · STT ${sttMs}ms`}
          {llmMs != null && ` · LLM ${llmMs}ms`}
          {ttsMs != null && ` · TTS ${ttsMs}ms`}
        </span>
      )}
    </div>
  );
}
