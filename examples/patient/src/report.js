export function summarize(orders, options = {}) {
  const lines = [];
  let refunds = 0;
  for (const order of orders) {
    if (order.status === "refunded") {
      refunds++;
      if (options.includeRefunds) {
        lines.push(`refund ${order.id}`);
      }
    } else if (order.status === "paid") {
      if (order.total > 100) {
        if (order.express) {
          lines.push(`big express ${order.id}`);
        } else {
          lines.push(`big ${order.id}`);
        }
      } else if (order.total > 0) {
        lines.push(`small ${order.id}`);
      } else {
        lines.push(`free ${order.id}`);
      }
    } else {
      for (const item of order.items ?? []) {
        if (item.backordered) {
          lines.push(`waiting ${order.id} ${item.sku}`);
        }
      }
    }
  }
  return { lines, refunds };
}
