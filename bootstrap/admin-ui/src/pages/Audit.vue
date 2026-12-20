<script setup>
import { onMounted, ref } from 'vue'
import { Select as TSelect, Table as TTable } from 'tdesign-vue-next'
import { api } from '../api'

const emit = defineEmits(['unauthorized'])
const events = ref([])
const filters = ref({ actor: '', action: '', outcome: '' })
const loading = ref(false)
const error = ref('')

const eventColumns = [
  { colKey: 'at', title: '时间', width: 190 }, { colKey: 'actor', title: '操作者' },
  { colKey: 'action', title: '操作' }, { colKey: 'target', title: '对象' }, { colKey: 'outcome', title: '结果' },
]
const actions = {
  login: '登录', logout: '退出', 'bind-authy': '绑定 Authy', 'recover-authy': '开始恢复',
  'issue-owner-recovery': '控制台签发恢复码', 'restore-auth-state': '清理恢复的旧会话',
  'invite-user': '邀请用户', 'reissue-invite': '重发邀请', 'disable-user': '停用用户', 'enable-public-admin': '启用公网管理',
  'manual-site-deploy': '上传手动站点', 'manual-site-retry': '重试部署', 'manual-domain-create': '创建站点分组',
  'manual-site-unpublish': '下线站点', 'manual-site-delete': '删除站点', 'manual-site-reopen': '重新开启站点',
  'preview-unpublish': '关闭预览', 'preview-reopen': '重新开启预览', 'preview-delete': '永久删除预览',
  'update-policy': '设置自动更新', 'auto-install': '自动安装版本',
  'update-release-source': '修改更新源', 'update-ghcr-credentials': '更新 GHCR 读取凭据', 'install-version': '安装版本', save: '保存发布配置',
  'save-cloudflare': '保存预览域设置', 'save-rate-policy': '保存限额', 'enable-renewal': '配置证书',
  apply: '应用发布配置', restart: '重启发布服务', status: '查询发布服务',
}
const outcomes = { waiting: '等待 HTTPS', requested: '已提交', success: '成功', failed: '失败' }
const options = (values) => Object.entries(values).map(([value, label]) => ({ label, value }))
const date = (value) => new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' }).format(new Date(value))

async function refresh() {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try {
    const result = await api('/api/audit?' + new URLSearchParams({ actor: filters.value.actor, action: filters.value.action || '', outcome: filters.value.outcome || '' }))
    events.value = result.events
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
  <div>
    <header class="page-heading">
      <h1>操作审计</h1>
      <t-button variant="outline" :loading="loading" @click="refresh">刷新</t-button>
    </header>
    <t-alert v-if="error" theme="error" :message="error" />
    <t-card title="审计记录" subtitle="保留 90 天，显示最近 100 条匹配记录" class="service-card table-card">
      <form class="settings-actions" @submit.prevent="refresh">
        <label class="field"><span>操作者</span><t-input v-model="filters.actor" placeholder="邮箱或历史用户名" /></label>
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
  </div>
</template>
