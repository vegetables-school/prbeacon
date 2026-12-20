<script setup>
import { onMounted, onUnmounted, ref } from 'vue'
import { api } from '../api'
import { formatTime } from '../format'

const props = defineProps({ kind: String })
const emit = defineEmits(['completed', 'unauthorized'])
const rows = ref([])
const error = ref('')
const retrying = ref('')
const paused = ref(false)
let timer
let revision = 0

function track(job) {
  revision++
  error.value = ''
  rows.value = [job, ...rows.value.filter(row => row.host !== job.host)]
  schedule(10)
}

function schedule(remaining) {
  clearTimeout(timer)
  const waiting = rows.value.some(row => row.phase === 'waiting')
  paused.value = waiting && remaining === 0
  if (waiting && remaining > 0) timer = setTimeout(() => load(remaining - 1), 5000)
}

async function load(remaining = 10) {
  clearTimeout(timer)
  const current = ++revision
  try {
    const jobs = await api('/api/deployments')
    if (current !== revision) return
    const next = jobs.filter(row => row.target.startsWith('manual/') === (props.kind === 'manual'))
    if (rows.value.some(row => !next.some(item => item.job === row.job))) emit('completed')
    rows.value = next
    error.value = ''
  } catch (reason) {
    if (current !== revision) return
    if (reason.status === 401) return emit('unauthorized')
    error.value = reason.message
  }
  schedule(remaining)
}

async function retry(row) {
  retrying.value = row.job
  try {
    await api('/api/manual-sites/manage', { operation: 'retry', slug: row.job })
    track({ ...row, phase: 'waiting', message: '' })
  } catch (reason) {
    if (reason.status === 401) emit('unauthorized')
    else error.value = reason.message
  } finally { retrying.value = '' }
}

onMounted(() => { if (props.kind === 'pr') load() })
onUnmounted(() => { revision++; clearTimeout(timer) })
defineExpose({ track, load, rows, retry, retrying, paused })
</script>

<template>
  <t-alert v-if="error" theme="error" :message="error" />
  <template v-if="kind === 'pr'">
    <t-alert v-for="row in rows" :key="row.job" :theme="row.phase === 'failed' ? 'error' : 'info'">
      <strong>{{ row.host }}</strong>
      <template v-if="row.phase === 'waiting'">
        产物已保存，正在等待 HTTPS 证书和回源验证。通常需要几分钟，验证通过后自动发布，可关闭页面。
      </template>
      <template v-else>
        {{ row.message }} 可在 {{ formatTime((row.created + 86400) * 1000) }} 前复用此产物。
        <t-button size="small" variant="outline" :loading="retrying === row.job" :disabled="!!retrying" @click="retry(row)">重试部署</t-button>
      </template>
    </t-alert>
    <t-button v-if="paused" variant="outline" @click="load()">刷新部署状态</t-button>
  </template>
</template>
