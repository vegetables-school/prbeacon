<script setup>
import { onMounted, onUnmounted, ref } from 'vue'
import { Select as TSelect, Table as TTable } from 'tdesign-vue-next'
import { api } from '../api'
import OwnerCodeField from '../OwnerCodeField.vue'

const emit = defineEmits(['unauthorized'])
const users = ref([])
const events = ref([])
const name = ref('')
const filters = ref({ actor: '', action: '', outcome: '' })
const invitation = ref(null)
const pending = ref(null)
const ownerCode = ref('')
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const operationError = ref('')
const notice = ref('')
const now = ref(Date.now())
let timer

const columns = [
  { colKey: 'name', title: '用户名' }, { colKey: 'role', title: '角色' },
  { colKey: 'state', title: '状态' }, { colKey: 'expiry', title: '邀请到期' },
  { colKey: 'actions', title: '操作' },
]
const eventColumns = [
  { colKey: 'at', title: '时间', width: 190 }, { colKey: 'actor', title: '操作者' },
  { colKey: 'action', title: '操作' }, { colKey: 'target', title: '对象' }, { colKey: 'outcome', title: '结果' },
]
const actions = {
  login: '登录', logout: '退出', 'bind-authy': '绑定 Authy', 'recover-authy': '开始恢复',
  'issue-owner-recovery': '控制台签发恢复码', 'restore-auth-state': '清理恢复的旧会话',
  'invite-user': '邀请用户', 'reissue-invite': '重发邀请', 'disable-user': '停用用户', 'enable-public-admin': '启用公网管理',
  'preview-unpublish': '关闭预览', 'preview-reopen': '重新开启预览', 'preview-delete': '永久删除预览',
  'update-release-source': '修改更新源', 'install-version': '安装版本', save: '保存发布配置',
  'save-cloudflare': '保存预览域设置', 'save-rate-policy': '保存限额', 'enable-renewal': '配置证书',
  apply: '应用发布配置', restart: '重启发布服务', status: '查询发布服务',
}
const outcomes = { requested: '已提交', success: '成功', failed: '失败' }
const options = (values) => Object.entries(values).map(([value, label]) => ({ label, value }))
const date = (value) => new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' }).format(new Date(value))

function state(row) {
  if (!row.enabled) return ['已停用', 'default']
  if (row.enrolled) return ['已启用', 'success']
  if (row.role === 'owner') return ['待恢复', 'warning']
  if (!row.inviteExpiresAt) return ['待邀请', 'default']
  return row.inviteExpiresAt <= now.value ? ['邀请已过期', 'warning'] : ['待绑定', 'warning']
}

async function refresh() {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try {
    const result = await api('/api/accounts?' + new URLSearchParams({ actor: filters.value.actor, action: filters.value.action || '', outcome: filters.value.outcome || '' }))
    now.value = Date.now()
    users.value = result.users
    events.value = result.events
  } catch (failure) {
    if (failure.status === 401) emit('unauthorized')
    else error.value = failure.message
  } finally {
    loading.value = false
  }
}

function confirm(action, target) {
  if (!target || busy.value) return
  const existing = users.value.find(({ name }) => name === target.toLowerCase())
  pending.value = { action, target, reissue: Boolean(existing?.inviteExpiresAt) }
  ownerCode.value = ''
  operationError.value = ''
  notice.value = ''
}

function closeConfirmation() {
  if (busy.value) return
  pending.value = null
  ownerCode.value = ''
}

async function submit() {
  if (busy.value || !pending.value || !/^\d{6}$/.test(ownerCode.value)) return
  const { action, target } = pending.value
  busy.value = true
  operationError.value = ''
  try {
    const result = await api('/api/accounts/' + action, { name: target, ownerCode: ownerCode.value })
    pending.value = null
    if (action === 'invite') {
      name.value = ''
      invitation.value = result
    } else {
      notice.value = '后台会话已撤销。SSH 公钥需在服务器移除。'
    }
    await refresh()
  } catch (failure) {
    if (failure.status === 401) emit('unauthorized')
    else operationError.value = failure.message
  } finally {
    ownerCode.value = ''
    busy.value = false
  }
}

onMounted(() => {
  refresh()
  timer = setInterval(() => { now.value = Date.now() }, 30_000)
})
onUnmounted(() => clearInterval(timer))
</script>

<template>
  <div>
    <header class="page-heading">
      <div><h1>账号与审计</h1><p>邀请本机后台管理员，查看登录和管理操作。每人需要自己的 SSH 权限。</p></div>
      <t-button variant="outline" :loading="loading" :disabled="busy" @click="refresh">刷新</t-button>
    </header>
    <t-alert v-if="error" theme="error" :message="error" />
    <t-alert v-if="notice" theme="success" :message="notice" />
    <t-card title="管理员" class="table-card">
      <form class="settings-actions" @submit.prevent="confirm('invite', name.trim())">
        <label class="field"><span>新管理员用户名</span><t-input v-model="name" /></label>
        <t-button type="submit" :disabled="!name.trim() || busy">生成邀请</t-button>
      </form>
      <t-table row-key="name" :columns="columns" :data="users" :loading="loading">
        <template #role="{ row }">{{ row.role === 'owner' ? '所有者' : '预览管理员' }}</template>
        <template #state="{ row }">
          <t-tag variant="light" :theme="state(row)[1]">{{ state(row)[0] }}</t-tag>
        </template>
        <template #expiry="{ row }">{{ row.inviteExpiresAt ? date(row.inviteExpiresAt) : '—' }}</template>
        <template #actions="{ row }">
          <template v-if="row.role !== 'owner'">
            <t-button v-if="!row.enrolled" variant="text"
              @click="confirm('invite', row.name)">{{ row.inviteExpiresAt ? '重发邀请' : '生成邀请' }}</t-button>
            <t-button v-if="row.enabled" theme="danger" variant="text" @click="confirm('disable', row.name)">停用</t-button>
          </template>
        </template>
      </t-table>
    </t-card>
    <t-card title="审计记录" subtitle="保留 90 天，显示最近 100 条匹配记录" class="service-card table-card">
      <form class="settings-actions" @submit.prevent="refresh">
        <label class="field"><span>操作者</span><t-input v-model="filters.actor" placeholder="用户名" /></label>
        <label class="field"><span>操作</span><t-select v-model="filters.action" placeholder="全部操作" :options="options(actions)" clearable /></label>
        <label class="field"><span>结果</span><t-select v-model="filters.outcome" placeholder="全部结果" :options="options(outcomes)" clearable /></label>
        <t-button type="submit" variant="outline" :loading="loading">筛选</t-button>
      </form>
      <t-table row-key="id" :columns="eventColumns" :data="events" :loading="loading">
        <template #at="{ row }">{{ date(row.at) }}</template>
        <template #action="{ row }">{{ actions[row.action] || row.action }}</template>
        <template #outcome="{ row }">{{ outcomes[row.outcome] }}</template>
      </t-table>
    </t-card>
    <t-dialog :visible="Boolean(invitation)" header="管理员邀请" role="dialog" aria-label="管理员邀请" aria-modal="true"
      :close-on-overlay-click="false" :close-on-esc-keydown="false" @close="invitation = null">
      <template #footer><t-button variant="outline" @click="invitation = null">关闭邀请</t-button></template>
      <template v-if="invitation">
        <p>请安全发送给 {{ invitation.name }}。对方通过 SSH 打开本机后台，选择「接受邀请」。</p>
        <p><code>{{ invitation.invitation }}</code></p>
        <p>有效至 {{ date(invitation.expires) }}。</p>
      </template>
    </t-dialog>
    <t-dialog :visible="Boolean(pending)" header="验证所有者身份" role="dialog" aria-label="验证所有者身份" aria-modal="true"
      :confirm-btn="{ content: pending?.action === 'disable' ? '确认停用' : '确认生成邀请', loading: busy, disabled: !/^\d{6}$/.test(ownerCode) }"
      :close-on-overlay-click="false" @confirm="submit" @close="closeConfirmation" @cancel="closeConfirmation">
      <form v-if="pending" class="device" @submit.prevent="submit">
        <p v-if="pending.action === 'disable'">停用 {{ pending.target }} 将立即撤销该账号的后台会话和邀请。</p>
        <p v-else-if="pending.reissue">为 {{ pending.target }} 重发邀请，旧邀请码会立即失效。</p>
        <p v-else>为 {{ pending.target }} 生成仅可使用一次的邀请。</p>
        <t-alert v-if="operationError" theme="error" :message="operationError" />
        <OwnerCodeField v-model="ownerCode" :disabled="busy" />
      </form>
    </t-dialog>
  </div>
</template>
