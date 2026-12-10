<script setup>
import { computed, onMounted, ref } from 'vue'
import { api } from '../api'
import { formatBytes } from '../format'
import Resources from './Resources.vue'
import VisitTrend from './VisitTrend.vue'

const emit = defineEmits(['unauthorized', 'navigate'])
const projects = ref([])
const loading = ref(false)
const error = ref('')
const published = computed(() => projects.value.reduce((total, project) => total + project.publishedCount, 0))
const bytes = computed(() => projects.value.reduce((total, project) => total + project.bytes, 0))

async function refresh() {
  loading.value = true
  error.value = ''
  try {
    projects.value = await api('/api/projects?storage=1')
  } catch (failure) {
    if (failure.status === 401) emit('unauthorized')
    else error.value = failure.message
  } finally {
    loading.value = false
  }
}

onMounted(refresh)
</script>

<template>
  <section>
    <div class="page-heading">
      <div><h1>部署预览</h1><p>查看发布汇总和服务器资源。仓库和 PR 明细在「项目管理」。</p></div>
      <t-button tag="a" href="/projects" @click="emit('navigate', $event, '/projects')">查看仓库和 PR</t-button>
    </div>
    <t-alert v-if="error" theme="error" :message="error" />
    <div class="stats" :aria-busy="loading">
      <t-card :bordered="false"><span>仓库</span><strong>{{ loading ? '—' : projects.length }}</strong></t-card>
      <t-card :bordered="false"><span>已发布预览</span><strong>{{ loading ? '—' : published }}</strong></t-card>
      <t-card :bordered="false"><span>预览产物占用</span><strong>{{ loading ? '—' : formatBytes(bytes) }}</strong></t-card>
    </div>
    <t-card :bordered="false" class="dashboard-visits">
      <VisitTrend @unauthorized="emit('unauthorized')" />
    </t-card>
    <Resources />
  </section>
</template>
