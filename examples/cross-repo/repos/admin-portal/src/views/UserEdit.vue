<script setup lang="ts">
import http from "../lib/http";

async function save(id: string, name: string, email: string) {
  // Sends name and email only.
  await http.put(`/users/${id}`, { name, email });
}
</script>

<template>
  <button @click="save('1', 'Ada', 'ada@example.com')">Save</button>
</template>
