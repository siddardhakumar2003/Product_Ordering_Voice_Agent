export default function OrderStatePanel({ orderState }) {
  if (!orderState) return null;

  return (
    <div className="order-state-panel">
      <h3>Current Order</h3>
      {orderState.lines.length === 0 ? (
        <p className="order-state-panel__empty">No items yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>SKU</th>
              <th>Qty</th>
              <th>Unit</th>
              <th>Value (₹)</th>
            </tr>
          </thead>
          <tbody>
            {orderState.lines.map((line) => (
              <tr key={line.skuId}>
                <td>{line.productName}</td>
                <td>{line.quantityUnits}</td>
                <td>{line.sellingUnit}</td>
                <td>{line.lineValueInr}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="order-state-panel__total">Total: ₹{orderState.orderValueInr}</p>
      <p className="order-state-panel__badge">
        {orderState.confirmed
          ? "✅ Confirmed"
          : orderState.confirmationRequested
            ? "⏳ Read back — awaiting confirmation"
            : "Not yet read back"}
      </p>
    </div>
  );
}
