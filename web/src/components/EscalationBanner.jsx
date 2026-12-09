const MESSAGES = {
  do_not_call: "Retailer asked not to be called again — do-not-call flag recorded.",
  escalate_to_human: "Call handed off to a human sales representative.",
  forced_escalation: "Call escalated after repeated issues the agent couldn't resolve.",
  ended_by_user: "Call ended.",
  disconnected: "Connection lost.",
};

export default function EscalationBanner({ reason }) {
  if (!reason) return null;
  return <div className="escalation-banner">{MESSAGES[reason] ?? `Call ended: ${reason}`}</div>;
}
