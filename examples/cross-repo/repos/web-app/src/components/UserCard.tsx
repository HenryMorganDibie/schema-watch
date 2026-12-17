import { useUser } from "@/hooks/useUser";

export function UserCard({ id }: { id: string }) {
  const { data: user } = useUser(id);
  return (
    <section>
      <img src={user.profile.avatarUrl} alt="" />
      <h2>{user.displayName}</h2>
      <small>#{user.userId}</small>
    </section>
  );
}
