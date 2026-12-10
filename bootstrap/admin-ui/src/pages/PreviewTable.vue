<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { Empty as TEmpty, MessagePlugin, Pagination as TPagination, RadioButton as TRadioButton, RadioGroup as TRadioGroup, Table as TTable } from 'tdesign-vue-next'
import { api, runJob } from '../api'
import OwnerCodeField from '../OwnerCodeField.vue'
import { formatBytes, formatTime } from '../format'
import VisitTrend from './VisitTrend.vue'

const props = defineProps({ repositoryId: { type: String, required: true }, accessRole: String, authMethod: String })
const emit = defineEmits(['unauthorized', 'changed'])
const rows = ref([])
const loading = ref(false)
const historyRows = ref([])
const historyLoading = ref(false)
const historyError = ref('')
const error = ref('')
const query = ref('')
const view = ref('current')
const page = ref(1)
const pageSize = 10
const operation = ref(null)
const saving = ref(false)
const pending = ref(null)
const ownerCode = ref('')
const ownerError = ref('')
const needsOwnerCode = computed(() => props.authMethod === 'authy' && pending.value?.action === 'delete')
watch(pending, () => {
  ownerCode.value = ''
  ownerError.value = ''
})
const traffic = ref(null)
const trafficBusy = ref(false)
const trafficError = ref('')
const trafficPage = ref(1)
const trafficPageSize = 6
const health = ref({})
let probeTimer
let probeSequence = 0
const trafficRows = computed(() => {
  const start = (trafficPage.value - 1) * trafficPageSize
  return traffic.value?.pages.slice(start, start + trafficPageSize) ?? []
})
const states = {
  online: { label: '已发布', theme: 'primary' },
  offline: { label: '已下线', theme: 'warning' },
}
const management = {
  delete: { title: '删除部署', confirm: '确认删除', theme: 'danger', detail: '此 PR 的全部预览版本和文件将被删除。' },
  unpublish: { title: '关闭预览', confirm: '确认关闭', theme: 'danger', detail: '公网链接将停止访问，已发布的文件会保留。' },
  reopen: { title: '重新开启预览', confirm: '确认开启', theme: 'primary', detail: '服务端验证 PR 仍开放且当前 SHA 与产物一致后，将恢复原公开链接。' },
}
const confirmation = computed(() => pending.value && management[pending.value.action])
const columns = [
  { colKey: 'pull', title: '触发 PR', width: 115 },
  { colKey: 'endpoint', title: '预览地址', minWidth: 212 },
  { colKey: 'status', title: '发布与可达性', width: 142 },
  { colKey: 'deployment', title: '部署记录', minWidth: 158 },
  { colKey: 'bytes', title: '占用', width: 80 },
  { colKey: 'actions', title: '操作', minWidth: 200 },
]
const historyColumns = [
  { colKey: 'pull', title: '触发 PR', width: 110 },
  { colKey: 'previousUrl', title: '原预览地址', minWidth: 180 },
  { colKey: 'deployment', title: '部署记录', minWidth: 165 },
  { colKey: 'deletedAt', title: '删除时间', minWidth: 155 },
]
const selectedRows = computed(() => {
  if (view.value === 'deleted') return historyRows.value
  const status = view.value === 'archived' ? 'offline' : 'online'
  return rows.value.filter((row) => row.status === status)
})
const filtered = computed(() => {
  const needle = query.value.trim().toLowerCase()
  return selectedRows.value.filter((row) => !needle || [row.repository, row.repositoryId, row.actor, row.author, '#' + row.pr, row.pr].some(
    (item) => item?.toLowerCase().includes(needle),
  ))
})
const visibleRows = computed(() => filtered.value.slice((page.value - 1) * pageSize, page.value * pageSize))
const probeIds = computed(() => view.value === 'deleted' ? [] : visibleRows.value.filter((row) => row.url))
const healthLabels = {
  reachable: '通过', unreachable: '未通过', inactive: '未启用', unknown: '探测失败',
}
watch(view, (selected) => {
  page.value = 1
  if (selected === 'deleted') refreshHistory()
})
watch(query, () => { page.value = 1 })
watch(operation, async (row) => {
  traffic.value = null
  trafficPage.value = 1
  trafficError.value = ''
  trafficBusy.value = Boolean(row)
  if (!row) return
  try {
    const result = await api('/api/visits?' + new URLSearchParams({ preview: row.id }))
    if (operation.value === row) traffic.value = result
  } catch (failure) {
    if (operation.value === row) trafficError.value = failure.message
  } finally {
    if (operation.value === row) trafficBusy.value = false
  }
})
watch(filtered, (data) => { page.value = Math.min(page.value, Math.max(1, Math.ceil(data.length / pageSize))) })
watch(probeIds, () => {
  health.value = {}
  updateHealth()
})

async function updateHealth() {
  const sequence = ++probeSequence
  const targets = probeIds.value
  if (!targets.length) return
  const params = new URLSearchParams(targets.map(({ id }) => ['preview', id]))
  try {
    const result = await api(`/api/preview-health?${params}`)
    if (sequence === probeSequence) health.value = result
  } catch (failure) {
    if (sequence !== probeSequence) return
    if (failure.status === 401) emit('unauthorized')
    else health.value = Object.fromEntries(targets.map(({ id }) => [id, { state: 'unknown' }]))
  }
}

async function refresh() {
  error.value = ''
  loading.value = true
  try {
    rows.value = await api('/api/previews?' + new URLSearchParams({ repository: props.repositoryId }))
  } catch (failure) {
    if (failure.status === 401) emit('unauthorized')
    else error.value = failure.message
  } finally {
    loading.value = false
  }
}

async function refreshHistory() {
  if (historyLoading.value) return
  historyError.value = ''
  historyLoading.value = true
  try {
    historyRows.value = await api('/api/previews?' + new URLSearchParams({ repository: props.repositoryId, deleted: '1' }))
  } catch (failure) {
    historyRows.value = []
    if (failure.status === 401) emit('unauthorized')
    else historyError.value = failure.message
  } finally {
    historyLoading.value = false
  }
}

async function manage() {
  if (saving.value || !pending.value || (needsOwnerCode.value && !/^\d{6}$/.test(ownerCode.value))) return
  const { action, row } = pending.value
  saving.value = true
  error.value = ''
  ownerError.value = ''
  try {
    const config = await runJob('manage-preview', {
      operation: action, repositoryId: row.repositoryId, pr: row.pr, release: row.release,
      ...(needsOwnerCode.value ? { ownerCode: ownerCode.value } : {}),
    })
    MessagePlugin.success(config.result?.message || '操作完成。')
    operation.value = null
    pending.value = null
    emit('changed')
    await refresh()
  } catch (failure) {
    if (failure.status === 401) emit('unauthorized')
    else if (needsOwnerCode.value) {
      ownerError.value = failure.message
      return
    } else MessagePlugin.error(failure.message)
    operation.value = null
    pending.value = null
  } finally {
    saving.value = false
    ownerCode.value = ''
  }
}

onMounted(() => {
  refresh()
  probeTimer = setInterval(updateHealth, 60_000)
})
onUnmounted(() => {
  clearInterval(probeTimer)
  probeSequence++
})
</script>

<template>
  <section class="project-preview-panel" aria-label="仓库 PR 预览">
    <t-alert v-if="error" theme="error" :message="error" />
    <VisitTrend :repository-id="repositoryId" :previews="rows" @unauthorized="emit('unauthorized')" />
    <div class="nested-preview-table">
      <div class="nested-preview-toolbar">
        <div class="preview-list-title">
          <strong>PR 预览</strong>
          <t-radio-group v-model="view" variant="default-filled" size="small" aria-label="预览记录视图">
            <t-radio-button value="current">进行中</t-radio-button>
            <t-radio-button value="archived">已归档</t-radio-button>
            <t-radio-button value="deleted">删除记录</t-radio-button>
          </t-radio-group>
        </div>
        <div class="table-filters">
          <t-input v-model="query" clearable aria-label="搜索预览" placeholder="搜索 PR 或发布者" />
        </div>
      </div>
      <p v-if="view !== 'deleted'" class="table-note muted">
        {{ view === 'archived' ? '已下线的预览及其部署记录。' : '固定地址指向最近成功发布的版本。服务器每分钟探测当前页的 HTTPS。' }}
      </p>
      <t-table v-if="view !== 'deleted'" row-key="id" :data="visibleRows" :columns="columns" :loading="loading" table-layout="auto" :hover="true">
        <template #pull="{ row }">
          <a v-if="row.githubUrl" class="pr-link" :href="row.githubUrl" :title="row.githubUrl"
            :aria-label="`在 GitHub 打开 ${row.repository} 的 PR #${row.pr}（新标签页）`"
            target="_blank" rel="noopener noreferrer">PR #{{ row.pr }} <span aria-hidden="true">↗</span></a>
          <t-tag v-else theme="danger" variant="light" size="small" :title="`PR #${row.pr}`">未解析</t-tag>
        </template>
        <template #endpoint="{ row }">
          <a v-if="row.url" class="preview-link" :href="row.url" target="_blank" rel="noopener noreferrer">{{ row.url }}</a>
          <span v-else-if="view === 'archived' && row.previousUrl" class="deleted-preview-address">{{ row.previousUrl }}</span>
          <span v-else class="muted">—</span>
        </template>
        <template #deployment="{ row }">
          <template v-if="row.release">
            <div>{{ formatTime(row.deployedAt) }}</div>
            <small class="muted">发布者 {{ row.actor || '—' }} · <code :title="row.sha">{{ row.sha.slice(0, 7) }}</code></small>
            <small v-if="row.expiresAt" class="muted cell-secondary">到期 {{ formatTime(row.expiresAt) }}</small>
          </template>
          <span v-else class="muted">—</span>
        </template>
        <template #bytes="{ row }">{{ row.release ? formatBytes(row.bytes) : '—' }}</template>
        <template #status="{ row }">
          <div class="status-stack">
            <t-tag :theme="states[row.status].theme" variant="light" size="small">{{ states[row.status].label }}</t-tag>
            <small v-if="row.url" class="health-status" :data-state="health[row.id]?.state"
              :title="health[row.id]?.checkedAt ? formatTime(health[row.id].checkedAt) : undefined">
              服务器：{{ healthLabels[health[row.id]?.state] ?? '探测中' }}<template v-if="health[row.id]?.http"> · {{ health[row.id].http }}</template>
            </small>
            <small v-if="row.url" class="muted">公网：未自动验证</small>
          </div>
        </template>
        <template #actions="{ row }">
          <div v-if="row.release" class="preview-actions">
            <t-button variant="text" size="small" @click="operation = row">查看详情</t-button>
            <t-button v-if="row.status === 'online'" theme="warning" variant="text" size="small" :disabled="saving"
              @click="pending = { action: 'unpublish', row }">关闭预览</t-button>
            <t-button v-if="row.canReopen" theme="primary" variant="outline" size="small" :disabled="saving"
              @click="pending = { action: 'reopen', row }">重新开启预览</t-button>
            <t-button v-if="props.accessRole === 'owner'" theme="danger" variant="text" size="small" :disabled="saving"
              @click="pending = { action: 'delete', row }">删除部署</t-button>
          </div>
        </template>
        <template #empty><t-empty :description="selectedRows.length ? '没有符合当前搜索的预览' : view === 'archived' ? '暂无归档预览' : '暂无进行中的预览'" /></template>
      </t-table>
      <template v-else>
        <t-alert v-if="historyError" theme="error" :message="historyError" />
        <t-table row-key="id" :data="visibleRows" :columns="historyColumns" :loading="historyLoading" table-layout="auto">
          <template #pull="{ row }">
            <a v-if="row.githubUrl" class="pr-link" :href="row.githubUrl" target="_blank" rel="noopener noreferrer">PR #{{ row.pr }} ↗</a>
            <span v-else>PR #{{ row.pr }} <t-tag theme="danger" variant="light" size="small">未解析</t-tag></span>
          </template>
          <template #previousUrl="{ row }">
            <span class="deleted-preview-address">{{ row.previousUrl || '未记录' }}</span>
          </template>
          <template #deployment="{ row }">
            <div>{{ formatTime(row.deployedAt) }}</div>
            <small class="muted">发布者 {{ row.actor || '—' }}</small>
            <small class="cell-secondary">
              <a v-if="row.runUrl" class="pr-link" :href="row.runUrl" target="_blank" rel="noopener noreferrer">发布任务 ↗</a>
              <span v-else class="muted">任务 #{{ row.runId }}</span>
              · <code :title="row.sha">{{ row.sha.slice(0, 7) }}</code>
            </small>
          </template>
          <template #deletedAt="{ row }">{{ formatTime(row.deletedAt) }}</template>
          <template #empty><t-empty :description="historyError ? '删除记录加载失败' : historyRows.length ? '没有符合当前搜索的删除记录' : '暂无删除记录'" /></template>
        </t-table>
      </template>
      <t-pagination v-if="filtered.length > pageSize" v-model:current="page" :page-size="pageSize" :total="filtered.length" :show-page-size="false" class="pagination" />
    </div>

    <t-dialog :visible="Boolean(operation)" header="预览详情" width="min(720px, calc(100vw - 24px))"
      placement="center" dialog-class-name="preview-detail-dialog" :close-on-overlay-click="false" @close="!saving && (operation = null)">
      <template v-if="operation">
        <div class="preview-detail-summary">
          <div>
            <p class="muted">{{ operation.repository || '仓库 ' + operation.repositoryId }}</p>
            <h2>PR #{{ operation.pr }}</h2>
          </div>
          <t-tag :theme="states[operation.status].theme" variant="light">{{ states[operation.status].label }}</t-tag>
        </div>
        <div class="preview-detail-links">
          <t-button v-if="operation.url" tag="a" :href="operation.url" target="_blank" rel="noopener noreferrer" size="small">打开预览 ↗</t-button>
          <t-button v-if="operation.githubUrl" tag="a" :href="operation.githubUrl" target="_blank" rel="noopener noreferrer" variant="outline" size="small">查看 GitHub PR ↗</t-button>
          <t-tag v-else theme="danger" variant="light" size="small">PR 地址未解析</t-tag>
          <t-button v-if="operation.runUrl" tag="a" :href="operation.runUrl" target="_blank" rel="noopener noreferrer" variant="outline" size="small">查看发布任务 ↗</t-button>
        </div>
        <div v-if="operation.url" class="preview-detail-endpoint">
          <a :href="operation.url" target="_blank" rel="noopener noreferrer">{{ operation.url }}</a>
          <p class="muted">服务器探测：{{ healthLabels[health[operation.id]?.state] ?? '探测中' }}<template v-if="health[operation.id]?.http"> · {{ health[operation.id].http }}</template> · 公网未自动验证</p>
        </div>
        <p v-else-if="operation.status === 'offline'" class="muted preview-detail-notice">
          当前预览链接已下线。{{ operation.canReopen ? '原产物仍在，可尝试重新开启预览。' : '原产物无法恢复，请重新运行发布工作流生成预览。' }}
        </p>
        <section class="preview-detail-section" aria-labelledby="deployment-title">
          <h2 id="deployment-title">部署信息</h2>
          <dl class="preview-detail-grid">
            <div><dt>部署时间</dt><dd>{{ formatTime(operation.deployedAt) }}</dd></div>
            <div><dt>到期时间</dt><dd>{{ operation.expiresAt ? formatTime(operation.expiresAt) : '尚未设置' }}</dd></div>
            <div><dt>发布者</dt><dd>{{ operation.actor || '—' }}</dd></div>
            <div><dt>PR 作者</dt><dd>{{ operation.author || '—' }}</dd></div>
            <div><dt>产物占用</dt><dd>{{ formatBytes(operation.bytes) }} · {{ operation.versions }} 个版本</dd></div>
            <div v-if="operation.unpublishedAt"><dt>下线时间</dt><dd>{{ formatTime(operation.unpublishedAt) }}</dd></div>
            <div v-if="operation.reopenedAt"><dt>最近开启</dt><dd>{{ formatTime(operation.reopenedAt) }}</dd></div>
            <div class="preview-detail-sha"><dt>提交 SHA</dt><dd><code>{{ operation.sha }}</code></dd></div>
          </dl>
        </section>
        <section class="traffic-view" aria-labelledby="traffic-title">
          <div class="traffic-heading">
            <h2 id="traffic-title">页面访问</h2>
            <span v-if="traffic?.available" class="muted">最近 7 天 · {{ traffic.total.toLocaleString() }} 次页面请求</span>
          </div>
          <p v-if="trafficBusy" class="muted">正在读取访问记录。</p>
          <p v-else-if="trafficError" class="muted">{{ trafficError }}</p>
          <template v-else-if="traffic?.available">
            <t-table v-if="traffic.pages.length" row-key="path" size="small" :data="trafficRows"
              :columns="[{ colKey: 'path', title: '页面路径' }, { colKey: 'count', title: '次数', width: 80, align: 'right' }]" />
            <p v-else class="muted">保留的日志中暂无页面访问。</p>
            <t-pagination v-if="traffic.pages.length > trafficPageSize" v-model:current="trafficPage"
              :page-size="trafficPageSize" :total="traffic.pages.length" :show-page-size="false" size="small" />
          </template>
          <p v-else class="muted">暂未收到访问日志。</p>
        </section>
      </template>
      <template #footer><t-button variant="outline" @click="operation = null">关闭详情</t-button></template>
    </t-dialog>
    <t-dialog :visible="Boolean(pending)" :header="confirmation?.title"
      :confirm-btn="{ content: confirmation?.confirm, theme: confirmation?.theme, loading: saving, disabled: needsOwnerCode && !/^\d{6}$/.test(ownerCode) }"
      :close-on-overlay-click="false" @confirm="manage" @close="!saving && (pending = null)" @cancel="!saving && (pending = null)">
      <template v-if="pending">
        <p>{{ pending.row.repository || '仓库 ' + pending.row.repositoryId }} · PR #{{ pending.row.pr }}</p>
        <p>{{ confirmation.detail }}</p>
        <t-alert v-if="ownerError" theme="error" :message="ownerError" />
        <form v-if="needsOwnerCode" @submit.prevent="manage">
          <OwnerCodeField v-model="ownerCode" :disabled="saving" />
        </form>
      </template>
    </t-dialog>
  </section>
</template>
