import { useQuery } from "@tanstack/react-query";
import { getUser } from "@/api/users";

export const useUser = (id: string) => useQuery({ queryKey: ["user", id], queryFn: () => getUser(id) });
