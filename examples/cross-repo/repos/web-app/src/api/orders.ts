export const getOrder = (id: string) => fetch(`/api/orders/${id}`).then((r) => r.json());
