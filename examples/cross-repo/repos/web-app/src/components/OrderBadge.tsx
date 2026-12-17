import { getOrder } from "../api/orders";

export async function OrderBadge({ id }: { id: string }) {
  const order = await getOrder(id);
  return <span>{order.total.toFixed(2)}</span>;
}
