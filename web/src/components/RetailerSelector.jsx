import { useEffect, useState } from "react";

export default function RetailerSelector({ value, onChange, disabled }) {
  const [retailers, setRetailers] = useState([]);

  useEffect(() => {
    fetch("/api/retailers")
      .then((r) => r.json())
      .then(setRetailers)
      .catch(() => setRetailers([]));
  }, []);

  return (
    <select value={value ?? ""} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
      <option value="" disabled>
        Select a retailer to call…
      </option>
      {retailers.map((r) => (
        <option key={r.retailerId} value={r.retailerId}>
          {r.name} — {r.city} ({r.preferredLanguage})
        </option>
      ))}
    </select>
  );
}
