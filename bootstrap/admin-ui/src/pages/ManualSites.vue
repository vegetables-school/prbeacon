<script setup>
import DeploymentQueue from './DeploymentQueue.vue'
import { computed, onMounted, ref } from 'vue'
import { Checkbox as TCheckbox, MessagePlugin, Table as TTable, RadioGroup as TRadioGroup, Select as TSelect } from 'tdesign-vue-next'
import { api } from '../api'
import { formatBytes, formatTime } from '../format'

const queue = ref(null)
const emit = defineEmits(['unauthorized'])
const rows = ref([])
const loading = ref(false)
const uploading = ref(false)
const error = ref('')
const view = ref('current')
const slug = ref('')
const group = ref('')
const domains = ref([])
const editor = ref(false)
const mode = ref('disabled')
const terms = ref(false)
const editorError = ref('')
const domainDialog = ref(false)
const domainLabel = ref('')
const domainBusy = ref(false)
const domainError = ref('')
const selected = ref(null)
const file = ref(null)
const fileInput = ref(null)
const result = ref(null)
const baseDomain = ref('')
const confirm = ref(null)
const columns = [
  { colKey: 'url', title: '站点地址', minWidth: 220 },
  { colKey: 'status', title: '状态', width: 100 },
  { colKey: 'deployment', title: '部署记录', minWidth: 210 },
  { colKey: 'bytes', title: '占用 / 配额', minWidth: 150 },
  { colKey: 'operation', title: '操作', minWidth: 230 },
]
const validSlug = computed(() => /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(slug.value))
const siteKey = computed(() => group.value === '@' ? slug.value : `${group.value}.${slug.value}`)
const selectedDomain = computed(() => domains.value.find((item) => item.label === group.value))
const previewAddress = computed(() => selected.value?.url ||
  (selectedDomain.value && validSlug.value ? `https://${slug.value}.${selectedDomain.value.domain}/` : ''))
const valid = computed(() => validSlug.value && selectedDomain.value && file.value && !uploading.value && !domainBusy.value)
const groupHost = computed(() => `${domainLabel.value || 'demos'}.${baseDomain.value}`)
const validDomain = computed(() => mode.value !== 'disabled' && (mode.value !== 'direct' || terms.value) && /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(domainLabel.value))
function openDomain() {
  domainLabel.value = ''
  domainError.value = ''
  terms.value = false
  domainDialog.value = true
}
async function createDomain() {
  if (!validDomain.value || domainBusy.value) return
  domainBusy.value = true
  domainError.value = ''
  try {
    const created = await api('/api/manual-domains', { label: domainLabel.value, terms: terms.value ? 'yes' : '' })
    domains.value = [...domains.value, created].sort((a, b) => a.label.localeCompare(b.label))
    group.value = created.label
    domainDialog.value = false
    domainLabel.value = ''
    MessagePlugin.success(mode.value === 'workers' ? '分组已创建，首次部署时自动配置 DNS 和 HTTPS。' : '二级域名已创建，DNS 与 HTTPS 已验证。')
  } catch (reason) {
    if (reason.status === 401) emit('unauthorized')
    else domainError.value = reason.message
  } finally { domainBusy.value = false }
}

function failure(reason) {
  if (reason.status === 401) emit('unauthorized')
  else error.value = reason.message
}
async function refresh() {
  loading.value = true
  error.value = ''
  try {
    const [sites, config] = await Promise.allSettled([
      api('/api/manual-sites?view=' + view.value), api('/api/manual-domains'),
    ])
    rows.value = sites.status === 'fulfilled' ? sites.value : []
    if (sites.status === 'rejected') failure(sites.reason)
    baseDomain.value = config.value?.rootDomain ?? ''
    mode.value = config.value?.mode ?? 'disabled'
    domains.value = config.value?.domains ?? []
    if (mode.value === 'workers') domains.value.unshift({ label: '@', domain: baseDomain.value })
    if (config.status === 'rejected') failure(config.reason)
  }
  catch (reason) { failure(reason) }
  finally { loading.value = false }
}
function edit(row = null) {
  editorError.value = ''
  editor.value = true
  selected.value = row
  slug.value = row?.slug.split('.').at(-1) ?? ''
  group.value = row ? (row.slug.includes('.') ? row.slug.split('.')[0] : '@') : selectedDomain.value?.label ?? domains.value[0]?.label ?? ''
  file.value = null
  if (fileInput.value) fileInput.value.value = ''
  result.value = null
}
function choose(event) {
  const chosen = event.target.files?.[0]
  if (chosen && (!chosen.name.toLowerCase().endsWith('.zip') || !chosen.size || chosen.size > 100 * 1024 * 1024)) {
    file.value = null
    event.target.value = ''
    MessagePlugin.warning('请选择 1 字节至 100 MiB 的 ZIP 文件。')
    return
  }
  file.value = chosen ?? null
}
async function upload() {
  if (!valid.value) return
  uploading.value = true
  error.value = ''
  result.value = null
  const query = new URLSearchParams({ slug: siteKey.value,
    expected: selected.value?.release ?? '', create: selected.value ? '0' : '1' })
  try {
    result.value = await api('/api/manual-sites/deploy?' + query, undefined, {
      method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file.value,
    })
    editor.value = false
    file.value = null
    if (fileInput.value) fileInput.value.value = ''
    if (result.value.phase === 'waiting') {
      const pending = result.value
      result.value = null
      queue.value.track(pending)
      MessagePlugin.info('ZIP 已保存，正在等待 HTTPS 生效。可离开页面，服务会自动发布。')
      return
    }
    MessagePlugin.success(selected.value ? '已更新 ZIP，访问地址不变。' : '站点已发布。')
    await refresh()
    queue.value?.load()
  } catch (reason) {
    if (reason.status === 401) emit('unauthorized')
    else editorError.value = reason.message
  } finally { uploading.value = false }
}
async function manage() {
  const action = confirm.value
  if (!action || uploading.value) return
  uploading.value = true
  error.value = ''
  try {
    await api('/api/manual-sites/manage', { slug: action.row.slug, expected: action.row.release, operation: action.operation })
    confirm.value = null
    result.value = null
    MessagePlugin.success({ unpublish: '站点已下线，产物仍保留。', reopen: '站点已重新开启，原地址已恢复。', delete: '站点产物已删除，记录已保留。' }[action.operation])
    await refresh()
  } catch (reason) { failure(reason) }
  finally { uploading.value = false }
}
onMounted(refresh)
</script>

<template>
  <section>
    <DeploymentQueue ref="queue" kind="manual" @completed="refresh" @unauthorized="emit('unauthorized')" />
    <div class="page-heading">
      <div><h1>手动站点</h1><p>上传静态网站，后续更新 ZIP 可保留原地址。</p></div>
      <div class="settings-actions">
        <t-button variant="outline" :disabled="loading || !baseDomain || uploading" @click="openDomain">创建二级域名</t-button>
        <t-button :disabled="loading || !baseDomain || uploading" @click="edit()">新建站点</t-button>
      </div>
    </div>
    <t-alert v-if="error" theme="error" :message="error" />
    <t-alert v-if="result?.url" theme="success"><a :href="result.url" target="_blank" rel="noopener noreferrer">{{ result.url }} ↗</a></t-alert>
    <t-dialog :visible="editor" :header="selected ? '更新 ZIP' : '新建站点'" width="min(540px, 94vw)"
      :confirm-btn="{ content: selected ? '上传并更新' : '新建并部署', loading: uploading, disabled: !valid }"
      :cancel-btn="{ disabled: uploading }" :close-btn="!uploading" :close-on-overlay-click="false"
      @confirm="upload" @close="!uploading && !domainDialog && (editor = false)">
      <div class="form-stack">
        <t-alert v-if="editorError" theme="error" :message="editorError" />
        <div v-if="!selected" class="field">
          <span>地址后缀</span>
          <div class="domain-row">
            <t-select v-model="group" :options="domains.map(item => ({ label: item.label === '@' ? item.domain + '（直接使用）' : item.domain, value: item.label }))"
              :placeholder="domains.length ? '选择二级域名' : '请先创建二级域名'" :disabled="uploading || !domains.length" />
            <t-button variant="outline" :disabled="uploading" @click="openDomain">创建二级域名</t-button>
          </div>
        </div>
        <div class="field">
          <strong aria-live="polite">完整预览地址：{{ previewAddress || (selectedDomain ? '输入地址标识后显示' : '请选择二级域名') }}</strong>
          <label v-if="!selected" class="field">地址标识（1–32 位）
            <t-input v-model="slug" :disabled="uploading" placeholder="例如 web" :maxlength="32"
              :status="slug && !validSlug ? 'error' : 'default'" tips="使用小写字母、数字和连字符，首尾不能为连字符。" />
          </label>
        </div>
        <div class="field">
          <span>静态产物 ZIP</span>
          <input ref="fileInput" type="file" hidden accept=".zip,application/zip" :disabled="uploading" @change="choose" />
          <div class="settings-actions">
            <t-button variant="outline" :disabled="uploading" @click="fileInput.click()">{{ file ? '重新选择' : '选择 ZIP' }}</t-button>
            <span>{{ file ? file.name + ' · ' + formatBytes(file.size) : '未选择文件' }}</span>
          </div>
          <small>根目录需包含 index.html。最大 100 MiB，解压后最多 300 MiB、5,000 项。</small>
        </div>
        <p v-if="mode === 'workers' && !selected" class="muted">首次部署会配置 DNS 和证书。验证未完成时，可使用相同地址重试。</p>
        <p class="muted">产物发布满 30 天自动清理。删除后该地址仍保留占用。</p>
      </div>
    </t-dialog>
    <t-card title="站点管理" :bordered="false" class="table-card">
      <template #actions><div class="settings-actions"><t-radio-group v-model="view" variant="default-filled" :options="[{ label: '站点', value: 'current' }, { label: '删除记录', value: 'deleted' }]" :disabled="loading || uploading" @change="result = null; refresh()" />
        <t-button variant="outline" :loading="loading" :disabled="uploading" @click="refresh">刷新</t-button>
      </div></template>
      <t-table row-key="slug" :data="rows" :columns="view === 'deleted' ? columns.slice(0, -1) : columns" :loading="loading" table-layout="auto" :pagination="{ defaultPageSize: 10, total: rows.length }" empty="暂无站点记录">
        <template #url="{ row }">
          <a v-if="row.status === 'online'" :href="row.url" target="_blank" rel="noopener noreferrer">{{ row.host }} ↗</a>
          <span v-else>{{ row.host }}</span>
          <div><t-tag size="small" variant="light">管理员手动部署</t-tag></div>
        </template>
        <template #status="{ row }"><t-tag :theme="row.status === 'online' ? 'success' : row.status === 'deleted' ? 'default' : 'warning'">{{ { online: '已发布', offline: '已下线', deleted: '已删除' }[row.status] }}</t-tag></template>
        <template #deployment="{ row }"><div>{{ row.actor }}</div><div>部署 {{ formatTime(row.deployedAt) }}</div><div>{{ row.deletedAt ? '删除 ' + formatTime(row.deletedAt) : '到期 ' + formatTime(row.expiresAt) }}</div><small :title="row.digest">ZIP SHA-256 {{ row.digest?.slice(0, 12) }}</small></template>
        <template #bytes="{ row }">{{ formatBytes(row.bytes) }}<span v-if="row.quotaBytes"> / {{ formatBytes(row.quotaBytes) }}</span></template>
        <template #operation="{ row }">
          <div v-if="row.status !== 'deleted'" class="settings-actions">
            <t-button size="small" variant="outline" :disabled="uploading" @click="edit(row)">更新 ZIP</t-button>
            <t-button size="small" :variant="row.status === 'online' ? 'outline' : 'base'" :theme="row.status === 'online' ? 'warning' : 'primary'" :disabled="uploading" @click="confirm = { row, operation: row.status === 'online' ? 'unpublish' : 'reopen' }">{{ row.status === 'online' ? '下线' : '重新开启' }}</t-button>
            <t-button size="small" theme="danger" variant="outline" :disabled="uploading" @click="confirm = { row, operation: 'delete' }">删除</t-button>
          </div>
        </template>
      </t-table>
    </t-card>
    <t-dialog :visible="domainDialog" header="创建二级域名" width="min(510px, 94vw)"
      :confirm-btn="{ content: mode === 'workers' ? '创建分组' : domainBusy ? '正在配置并验证' : '创建并验证', loading: domainBusy, disabled: !validDomain || domainBusy }"
      :cancel-btn="{ disabled: domainBusy }" :close-on-overlay-click="false" :close-btn="!domainBusy"
      @confirm="createDomain" @close="!domainBusy && (domainDialog = false)">
      <div class="form-stack">
        <label class="field">二级域名标识（1–32 位）
          <t-input v-model="domainLabel" :disabled="domainBusy" placeholder="例如 demos" :suffix="'.' + baseDomain"
            :maxlength="32" tips="可在一个域名下部署多个站点。" @change="domainError = ''" />
        </label>
        <div class="field">
          <strong>{{ mode === 'workers' ? groupHost : '*.' + groupHost }}</strong>
          <span>地址示例　https://web.{{ groupHost }}/</span>
        </div>
        <t-alert v-if="mode === 'disabled'" theme="warning" message="请先配置 Cloudflare Tunnel。系统不会自动开放源站。" />
        <p v-else-if="mode === 'workers'" class="muted">创建分组不占额度。首次部署每个站点时自动绑定一个 Workers 域名，验证证书和回源。更新 ZIP 复用原地址。</p>
        <template v-else>
          <div class="field">
            <span>DNS　{{ mode === 'tunnel' ? '自动配置 Tunnel 通配 CNAME' : '自动配置直连通配 A 记录，公开源站 IP' }}</span>
            <span>证书　{{ mode === 'tunnel' ? '复用 Cloudflare 边缘证书' : '自动申请或复用免费 Let’s Encrypt 通配证书' }}</span>
            <span>验证　HTTPS 回源通过后才可用于部署</span>
          </div>
          <t-checkbox v-if="mode === 'direct'" v-model="terms" :disabled="domainBusy">同意 <a href="https://letsencrypt.org/repository/" target="_blank" rel="noopener noreferrer">Let’s Encrypt 服务条款</a></t-checkbox>
          <p v-else class="muted">免费通用证书通常不覆盖这一层。缺少覆盖时停止，不会开通收费功能。</p>
        </template>
        <t-alert v-if="domainError" theme="error" :message="domainError" />
      </div>
    </t-dialog>
    <t-dialog :visible="Boolean(confirm)" :header="confirm?.operation === 'delete' ? '删除站点产物' : '确认站点操作'" :confirm-btn="{ loading: uploading, theme: confirm?.operation === 'delete' ? 'danger' : 'primary' }" :close-on-overlay-click="!uploading" :cancel-btn="{ disabled: uploading }" @confirm="manage" @close="!uploading && (confirm = null)">
      <p>{{ confirm?.row.host }}</p><p>{{ confirm?.operation === 'delete' ? '将永久删除该站点所有部署产物，保留地址和删除记录。此操作无法恢复。' : confirm?.operation === 'unpublish' ? '公网将不能访问此站点，产物保留至原到期时间。' : '使用保留的产物恢复原地址，不延长到期时间。' }}</p>
    </t-dialog>
  </section>
</template>

<style scoped>
section { display: grid; gap: 18px; }
.page-heading { margin-bottom: 0; flex-wrap: wrap; }
.form-stack { display: grid; gap: 20px; overflow-wrap: anywhere; }
.form-stack > * { min-width: 0; }
.domain-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 10px; }
@media (max-width: 480px) {
  .domain-row { grid-template-columns: 1fr; }
}
</style>
