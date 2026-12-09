const MESSAGES = {
  do_not_call: "Retailer asked not to be called again — do-not-call flag recorded. Call stays open.",
  escalate_to_human: "A human sales representative has been notified. Call stays open.",
  forced_escalation: "Escalated to a human after an issue the agent couldn't resolve. Call stays open.",
  ended_by_user: "Call ended.",
  disconnected: "Connection lost.",
};

export default function EscalationBanner({ reason }) {
  if (!reason) return null;
  return <div className="escalation-banner">{MESSAGES[reason] ?? `Call ended: ${reason}`}</div>;
}
