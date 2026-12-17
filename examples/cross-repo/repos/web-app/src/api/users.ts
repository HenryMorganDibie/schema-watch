import { http } from "./client";

export const getUser = (id: string) => http.get(`/users/${id}`).then((r) => r.data);

// Lives in the same module as getUser but never touches the network: a file
// that imports only this is not a consumer of the user endpoint.
export function formatUserName(first: string, last: string): string {
  return `${first} ${last}`.trim();
}
