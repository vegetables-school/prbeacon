<script setup>
const code = defineModel({ type: String, required: true })
defineProps({ disabled: Boolean })
</script>

<template>
  <label class="field">
    <span>新的 Authy 动态码</span>
    <t-input v-model="code" inputmode="numeric" maxlength="6" autocomplete="one-time-code" :disabled="disabled" />
    <span class="settings-hint muted">刚用过的动态码不能重用，请等待 Authy 的下一组验证码。</span>
  </label>
</template>
