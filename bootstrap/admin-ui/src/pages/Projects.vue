<script setup>
import DeploymentQueue from './DeploymentQueue.vue'
import { computed, onMounted, ref, watch } from 'vue'
import { Empty as TEmpty, Pagination as TPagination, Table as TTable } from 'tdesign-vue-next'
import { api } from '../api'
import { formatBytes, formatTime } from '../format'
import PreviewTable from './PreviewTable.vue'

const emit = defineEmits(['unauthorized'])
const queue = ref(null)
const projects = ref([])
const loading = ref(false)
const error = ref('')
const query = ref('')
const expanded = ref(null)
const page = ref(1)
const pageSize = 10
const columns = [
  { colKey: 'repository', title: '所属方 / 仓库', minWidth: 175 },
  { colKey: 'published', title: '预览', width: 115 },
  { colKey: 'publicHealth', title: '公网可达性', minWidth: 210 },
  { colKey: 'visits', title: '近 24 小时访问', width: 148 },
  { colKey: 'quota', title: '当前占用 / 配额', minWidth: 150 },
  { colKey: 'activity', title: '最近活动', width: 170 },
]
const filtered = computed(() => {
  const search = query.value.trim().toLowerCase()
  return projects.value.filter((project) =>
    project.repository?.toLowerCase().includes(search) || project.repositoryId.includes(search),
  )
})
const visible = computed(() => filtered.value.slice((page.value - 1) * pageSize, page.value * pageSize))

watch(query, () => { page.value = 1 })
watch(filtered, (rows) => { page.value = Math.min(page.value, Math.max(1, Math.ceil(rows.length / pageSize))) })
watch(visible, (rows) => {
  if (!rows.some((row) => row.repositoryId === expanded.value)) expanded.value = null
})

async function refresh() {
  if (loading.value) return
  error.value = ''
  loading.value = true
  try {
    projects.value = await api('/api/projects?quota=1&visits=1')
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
    <DeploymentQueue ref="queue" kind="pr" @completed="refresh" @unauthorized="emit('unauthorized')" />
    <div class="page-heading">
      <div><h1>项目管理</h1><p>按仓库查看预览状态和最近活动。</p></div>
      <t-button variant="outline" :loading="loading" @click="refresh(); queue.load()">刷新项目</t-button>
    </div>
    <t-alert v-if="error" theme="error" :message="error" />
    <t-card title="仓库" :bordered="false" class="table-card">
      <template #actions>
        <t-input v-model="query" clearable aria-label="搜索仓库" placeholder="搜索 owner/repo 或仓库 ID" />
      </template>
      <p v-if="projects.length" class="table-note muted">访问量按 Caddy 保留的 HTML 页面请求统计。公网暂无独立探测，已发布预览计为未验证。</p>
      <t-table row-key="repositoryId" :data="visible" :columns="columns" :loading="loading"
        :expanded-row-keys="expanded ? [expanded] : []" table-layout="auto" hover
        @expand-change="(keys) => expanded = keys.at(-1) ?? null">
        <template #repository="{ row }">
          <a v-if="row.repository" class="project-name" :href="'https://github.com/' + row.repository.split('/').map(encodeURIComponent).join('/')"
            target="_blank" rel="noopener noreferrer">{{ row.repository }} <span aria-hidden="true">↗</span></a>
          <span v-else class="project-name">仓库 {{ row.repositoryId }}</span>
        </template>
        <template #published="{ row }">
          <div>{{ row.publishedCount }} 个已发布</div>
          <small class="muted">{{ row.previewCount }} 条记录</small>
        </template>
        <template #publicHealth="{ row }">
          <div class="project-health">
            <t-tag theme="success" variant="light" size="small">可访问 {{ row.publicHealth.reachable }}</t-tag>
            <t-tag theme="danger" variant="light" size="small">不可访问 {{ row.publicHealth.unreachable }}</t-tag>
            <t-tag theme="warning" variant="light" size="small">未验证 {{ row.publicHealth.unverified }}</t-tag>
          </div>
        </template>
        <template #visits="{ row }">
          <span v-if="row.visits24h === null" class="muted" title="暂无可用访问日志">—</span>
          <span v-else>{{ row.visits24h.toLocaleString() }}</span>
        </template>
        <template #quota="{ row }">
          <span v-if="row.quota" title="当前占用包含已发布和已暂存文件">{{ formatBytes(row.quota.used) }} / {{ formatBytes(row.quota.limit) }}</span>
          <span v-else class="muted" title="配额或占用信息暂不可用">—</span>
        </template>
        <template #activity="{ row }">{{ formatTime(row.lastActivityAt) }}</template>
        <template #expandedRow="{ row }">
          <PreviewTable v-if="expanded === row.repositoryId" :key="row.repositoryId" :repository-id="row.repositoryId"
            @changed="refresh" @unauthorized="emit('unauthorized')" />
        </template>
        <template #empty>
          <t-empty :description="error ? '仓库列表加载失败' : projects.length ? '没有符合搜索条件的仓库' : '首次发布 PR 预览后，仓库会自动出现在这里'">
            <template v-if="!loading && !error && !projects.length" #action>
              <t-button href="/settings" variant="outline" size="small">打开发布配置</t-button>
            </template>
          </t-empty>
        </template>
      </t-table>
      <t-pagination v-if="filtered.length > pageSize" v-model:current="page" :page-size="pageSize"
        :total="filtered.length" :show-page-size="false" class="pagination" />
    </t-card>
  </section>
</template>
