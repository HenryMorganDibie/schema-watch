import { formatUserName } from "@/api/users";

export function UserName({ first, last }: { first: string; last: string }) {
  return <span>{formatUserName(first, last)}</span>;
}
