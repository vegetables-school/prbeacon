<script setup>
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from 'vue'

import { api } from '../api'

const resources = ref(null)
const failed = ref(false)
const samples = ref([])
const refreshing = ref(false)
const refreshedAt = ref(null)
const refreshInterval = 60_000
const trendMinutes = 15
const TvisionCharts = defineAsyncComponent(() => import('tvision-charts-vue-next'))
const gib = (bytes) => (bytes / 1024 ** 3).toFixed(1) + ' GiB'
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const chartLayout = {
  grid: { top: 12, right: 18, bottom: 30, left: 37 },
  legend: { show: false },
  animation: false,
}
const diskChart = computed(() => {
  if (!resources.value) return null
  const { used, available, total } = resources.value.disk
  return {
    ...chartLayout,
    xAxis: { data: ['已用', '可用', '系统保留'], boundaryGap: true },
    yAxis: { type: 'value', splitNumber: 3 },
    series: [{ name: '磁盘（GiB）', type: 'bar', data: [used, available, total - used - available].map(
      (bytes) => Number((bytes / 1024 ** 3).toFixed(2)),
    ) }],
  }
})
const cpuChart = computed(() => ({
  ...chartLayout,
  xAxis: { data: samples.value.map((sample) => time.format(new Date(sample.at))) },
  yAxis: { type: 'value', min: 0, max: 100, splitNumber: 4, axisLabel: { showMaxLabel: false } },
  series: [{ name: 'CPU 使用率（%）', type: 'line', data: samples.value.map((sample) => sample.usage) }],
}))
const loadWindow = ['1 分钟', '5 分钟', '15 分钟']
const pressureWindow = ['10 秒', '1 分钟', '5 分钟']
let timer

async function refresh() {
  if (refreshing.value) return
  refreshing.value = true
  try {
    const data = await api('/api/resources')
    resources.value = data
    refreshedAt.value = new Date()
    const minute = Math.floor(Date.parse(data.sampledAt) / refreshInterval)
    if (data.cpu.usage !== null && Number.isFinite(minute)) {
      const previous = samples.value.filter((sample) => sample.minute < minute && sample.minute > minute - trendMinutes)
      samples.value = [...previous, { at: data.sampledAt, minute, usage: data.cpu.usage }]
    }
    failed.value = false
  } catch {
    failed.value = true
  } finally {
    refreshing.value = false
  }
}

onMounted(() => {
  refresh()
  timer = setInterval(refresh, refreshInterval)
})
onUnmounted(() => clearInterval(timer))
</script>

<template>
  <section class="resource-panel" aria-label="服务器资源">
    <t-card title="磁盘容量" :bordered="false">
      <template #actions>
        <t-button size="small" theme="primary" variant="outline" :loading="refreshing" @click="refresh">刷新磁盘</t-button>
      </template>
      <template v-if="resources">
        <div class="metric-heading"><strong>{{ gib(resources.disk.used) }}</strong><span class="muted"> / 共 {{ gib(resources.disk.total) }}</span></div>
        <p class="muted">可用 {{ gib(resources.disk.available) }}</p>
        <TvisionCharts chart-type="bar" :options="diskChart" class="metric-chart" aria-hidden="true" />
      </template>
      <span v-else class="muted">{{ failed ? '暂时无法读取磁盘' : '正在读取磁盘' }}</span>
    </t-card>
    <t-card title="CPU 使用率" :bordered="false">
      <template #actions>
        <t-button size="small" theme="primary" variant="outline" :loading="refreshing" @click="refresh">刷新 CPU</t-button>
      </template>
      <template v-if="resources">
        <div class="metric-heading cpu-summary">
          <strong>{{ resources.cpu.usage === null ? '采样中' : resources.cpu.usage + '%' }}</strong>
          <t-tag size="small" variant="light">{{ resources.cpu.cores }} 核</t-tag>
        </div>
        <div class="cpu-breakdown">
          <div>
            <h3>平均负载</h3>
            <dl>
              <div v-for="(value, index) in resources.cpu.load" :key="loadWindow[index]">
                <dt>{{ loadWindow[index] }}</dt><dd>{{ value.toFixed(2) }}</dd>
              </div>
            </dl>
          </div>
          <div v-if="resources.cpu.pressure">
            <h3>CPU 等待压力</h3>
            <dl>
              <div v-for="(value, index) in resources.cpu.pressure" :key="pressureWindow[index]">
                <dt>{{ pressureWindow[index] }}</dt><dd>{{ value.toFixed(2) }}%</dd>
              </div>
            </dl>
          </div>
        </div>
        <TvisionCharts v-if="samples.length" chart-type="line" :options="cpuChart" class="metric-chart" aria-hidden="true" />
        <small class="muted">趋势最多显示最近 {{ trendMinutes }} 分钟</small>
      </template>
      <span v-else class="muted">{{ failed ? '暂时无法读取 CPU' : '正在读取 CPU' }}</span>
    </t-card>
    <p class="muted resource-refresh" role="status">
      <template v-if="refreshing">正在刷新资源</template>
      <template v-else-if="failed">刷新失败，请稍后重试。<template v-if="resources">仍显示上次成功读取的数据。</template></template>
      <template v-else>
        每分钟自动刷新
        <template v-if="refreshedAt"> · 最近刷新 <time :datetime="refreshedAt.toISOString()">{{ time.format(refreshedAt) }}</time></template>
      </template>
    </p>
  </section>
</template>
