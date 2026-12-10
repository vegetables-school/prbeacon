<script setup>
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import { Select as TSelect } from 'tdesign-vue-next'
import { api } from '../api'

const props = defineProps({
  repositoryId: { type: String, default: '' },
  previews: { type: Array, default: () => [] },
})
const emit = defineEmits(['unauthorized'])
const TvisionCharts = defineAsyncComponent(() => import('tvision-charts-vue-next'))
const period = ref('hourly')
const pr = ref('')
const trend = ref(null)
const loading = ref(false)
const error = ref('')
const refresh = ref(0)
const title = computed(() => props.repositoryId ? '仓库访问趋势' : '所有 PR 访问趋势')
const periods = [
  { value: 'hourly', label: '按小时', description: '最近 24 小时' },
  { value: 'daily', label: '按天', description: '最近 7 个自然日' },
]
const dateFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', month: 'numeric', day: 'numeric' })
const hourFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'UTC', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})
const prOptions = computed(() => [
  { value: '', label: '全部 PR' },
  ...props.previews.map(({ pr }) => ({ value: pr, label: `PR #${pr}` })),
])
const buckets = computed(() => trend.value?.[period.value] ?? [])
const total = computed(() => buckets.value.reduce((sum, bucket) => sum + bucket.count, 0))
const description = computed(() => periods.find(({ value }) => value === period.value).description)
const chart = computed(() => {
  const format = period.value === 'hourly' ? hourFormat : dateFormat
  return {
    grid: { top: 12, right: 12, bottom: 32, left: 45 },
    animation: false,
    legend: { show: false },
    tooltip: { trigger: 'axis' },
    xAxis: { data: buckets.value.map(({ start }) => format.format(start)), axisLabel: { hideOverlap: true } },
    yAxis: { type: 'value', minInterval: 1, splitNumber: 3 },
    series: [{ name: '页面访问', type: 'bar', data: buckets.value.map(({ count }) => count) }],
  }
})

watch(prOptions, (options) => {
  if (!options.some(({ value }) => value === pr.value)) pr.value = ''
})

watch([pr, refresh], async ([selected], _, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  loading.value = true
  error.value = ''
  trend.value = null
  const params = new URLSearchParams()
  if (props.repositoryId) params.set('repository', props.repositoryId)
  if (selected) params.set('pr', selected)
  try {
    const result = await api(`/api/visit-trend?${params}`)
    if (current) trend.value = result
  } catch (failure) {
    if (!current) return
    if (failure.status === 401) emit('unauthorized')
    else error.value = failure.message
  } finally {
    if (current) loading.value = false
  }
}, { immediate: true })
</script>

<template>
  <section class="project-visits" :aria-label="title">
    <div class="nested-preview-toolbar">
      <strong>{{ title }}</strong>
      <div class="project-visits-controls">
        <t-select v-if="repositoryId" v-model="pr" :options="prOptions" aria-label="按 PR 查看访问" />
        <div class="project-visits-period" role="group" aria-label="统计粒度">
          <t-button v-for="option in periods" :key="option.value" :aria-pressed="period === option.value"
            :variant="period === option.value ? 'base' : 'outline'" @click="period = option.value">{{ option.label }}</t-button>
        </div>
        <t-button variant="outline" :loading="loading" @click="refresh++">刷新访问</t-button>
      </div>
    </div>
    <p class="muted table-note" role="status">
      <template v-if="loading">正在读取访问日志。</template>
      <template v-else-if="error">{{ error }}</template>
      <template v-else-if="!trend?.available">暂无可用访问日志。</template>
      <template v-else>{{ description }} · {{ total.toLocaleString() }} 次页面访问 · UTC · 按保留日志统计</template>
    </p>
    <TvisionCharts v-if="trend?.available" chart-type="bar" :options="chart" class="project-visits-chart"
      role="img" :aria-label="`${description}页面访问趋势，共 ${total} 次`" />
  </section>
</template>
