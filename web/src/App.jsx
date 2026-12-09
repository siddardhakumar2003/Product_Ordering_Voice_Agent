import { useCallSocket } from "./hooks/useCallSocket.js";
import CallControls from "./components/CallControls.jsx";
import TranscriptPanel from "./components/TranscriptPanel.jsx";
import OrderStatePanel from "./components/OrderStatePanel.jsx";
import LatencyReadout from "./components/LatencyReadout.jsx";
import LanguageIndicator from "./components/LanguageIndicator.jsx";
import EscalationBanner from "./components/EscalationBanner.jsx";

export default function App() {
  const {
    status,
    micStatus,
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
  } = useCallSocket();

  return (
    <div className="app">
      <header className="app__header">
        <h1>Marico General Trade Telecalling — Demo</h1>
        {retailerProfile && (
          <p>
            Calling: <strong>{retailerProfile.name}</strong> ({retailerProfile.city}, {retailerProfile.state}){" "}
            <LanguageIndicator language={orderState?.language} />
          </p>
        )}
      </header>

      {error && <div className="error-banner">Error: {error}</div>}
      <EscalationBanner reason={escalation} />

      <CallControls
        status={status}
        micStatus={micStatus}
        onStartCall={startCall}
        onSendText={sendTextTurn}
        onStartListening={startListening}
        onStopListening={stopListening}
        onEndCall={endCall}
      />

      <LatencyReadout latency={latency} />

      <main className="app__main">
        <TranscriptPanel transcript={transcript} />
        <OrderStatePanel orderState={orderState} />
      </main>
    </div>
  );
}
