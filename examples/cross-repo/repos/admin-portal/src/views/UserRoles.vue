<script setup lang="ts">
import http from "../lib/http";

async function save(id: string, name: string, email: string, tenantId: string) {
  await http.put(`/users/${id}`, { name, email, tenantId });
}
</script>
