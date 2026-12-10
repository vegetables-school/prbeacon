<script setup>
import { ref } from 'vue'

const count = ref(0)
</script>

<template>
  <main>
    <h1>PRBeacon Vue Demo</h1>
    <p>点击按钮验证 Vue 已加载并能响应交互。</p>
    <button type="button" @click="count++">计数 {{ count }}</button>
  </main>
</template>

<style>
:root {
  font: 1rem/1.6 system-ui, sans-serif;
  color: #152c25;
  background: #f0f7f3;
}

body {
  display: grid;
  place-items: center;
  min-height: 100svh;
  margin: 0;
  padding: 1rem;
  box-sizing: border-box;
}

main {
  width: min(100%, 28rem);
  padding: clamp(1.5rem, 5vw, 3rem);
  box-sizing: border-box;
  border: 1px solid #bed7cc;
  border-radius: 1rem;
  background: white;
}

h1 {
  margin: 0;
  font-size: clamp(1.5rem, 7vw, 2.25rem);
}

p {
  margin: 0.5rem 0 1.5rem;
}

button {
  min-height: 2.75rem;
  padding: 0.5rem 1rem;
  border: 0;
  border-radius: 0.5rem;
  color: white;
  background: #1b644d;
  font: inherit;
  cursor: pointer;
}
</style>
