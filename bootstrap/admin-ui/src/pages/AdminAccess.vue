<script setup>
import { onMounted, ref } from 'vue'

import { api } from '../api'
import OwnerCodeField from '../OwnerCodeField.vue'

const props = defineProps({ authMethod: String })

const emit = defineEmits(['unauthorized'])
const status = ref(null)
const host = ref('')
const token = ref('')
const githubUser = ref('')
const githubClientId = ref('')
const loading = ref(false)
const action = ref('')
const error = ref('')
const message = ref('')
const enableTarget = ref(null)
const ownerCode = ref('')
const ownerError = ref('')

function openEnable() {
  if (props.authMethod !== 'authy') return submit('enable')
  ownerCode.value = ''
  ownerError.value = ''
  enableTarget.value = { host: status.value.candidate.host, selection: status.value.candidate.selection }
}

function closeEnable() {
  if (action.value) return
  enableTarget.value = null
  ownerCode.value = ''
}

function showFailure(failure) {
  if (failure.status === 401) emit('unauthorized')
  else error.value = failure.message
}

async function refresh() {
  if (loading.value || action.value) return
  loading.value = true
  error.value = ''
  try {
    status.value = await api('/api/admin-access')
  } catch (failure) {
    showFailure(failure)
  } finally {
    loading.value = false
  }
}

async function submit(operation) {
  if (loading.value || action.value) return
  if (operation === 'enable' && props.authMethod === 'authy' && (!enableTarget.value || !/^\d{6}$/.test(ownerCode.value))) return
  action.value = operation
  ownerError.value = ''
  error.value = ''
  message.value = ''
  try {
    let fields = {}
    if (operation === 'import') fields = { host: host.value.trim(), token: token.value.trim(), githubUser: githubUser.value, githubClientId: githubClientId.value }
    if (operation === 'enable' && enableTarget.value) fields = { selection: enableTarget.value.selection, ownerCode: ownerCode.value }
    status.value = await api('/api/admin-access/' + operation, fields)
    if (operation === 'enable') {
      enableTarget.value = null
      message.value = '公网管理已启用，本机后台仍可访问。'
    }
  } catch (failure) {
    if (enableTarget.value && failure.status !== 401) ownerError.value = failure.message
    else showFailure(failure)
  } finally {
    ownerCode.value = ''
    if (operation === 'import') token.value = ''
    action.value = ''
  }
}

function date(value) {
  return value ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : '—'
}

onMounted(refresh)
</script>

<template>
  <div>
    <header class="page-heading">
      <div>
        <h1>管理访问</h1>
        <p>默认只允许本机管理。需要远程访问时，可导入已经配置好的 Cloudflare 管理入口。</p>
      </div>
    </header>
    <t-loading :loading="loading">
      <t-card title="公网管理">
        <t-alert v-if="error" theme="error" :message="error" />
        <t-alert v-if="message" theme="success" :message="message" />
        <template v-if="status?.enabled">
          <dl class="details">
            <dt>状态</dt><dd><t-tag theme="success" variant="light">已启用</t-tag></dd>
            <dt>管理地址</dt><dd><a :href="'https://' + status.host" target="_blank" rel="noopener noreferrer">{{ status.host }}</a></dd>
          </dl>
          <p v-if="!status.editable" class="settings-hint muted">公网设置由本机入口或服务器配置管理。</p>
        </template>
        <template v-else-if="status?.candidate">
          <dl class="details">
            <dt>管理域名</dt><dd>{{ status.candidate.host }}</dd>
            <dt>Access 应用</dt><dd>{{ status.candidate.application }}</dd>
            <dt>允许的邮箱</dt><dd>{{ status.candidate.email }}</dd>
            <dt>Access 会话</dt><dd>{{ status.candidate.sessionDuration || '继承 Cloudflare 设置' }}</dd>
            <dt>验证器会话</dt><dd>{{ status.candidate.mfaDuration }}</dd>
            <dt>证书到期</dt><dd>{{ date(status.candidate.certificateExpiresAt) }}</dd>
            <dt>浏览器验证</dt><dd><t-tag :theme="status.candidate.verified ? 'success' : 'warning'" variant="light">
              {{ status.candidate.verified ? '已通过' : '待完成' }}
            </t-tag></dd>
          </dl>
          <p class="settings-hint">请在 {{ date(status.candidate.expiresAt) }} 前完成验证，再返回本机启用。</p>
          <div class="settings-actions">
            <t-button tag="a" variant="outline" :href="'https://' + status.candidate.host" target="_blank" rel="noopener noreferrer">打开公网验证页</t-button>
            <t-button variant="outline" :loading="loading" :disabled="Boolean(action)" @click="refresh">检查验证结果</t-button>
            <t-button :disabled="!status.candidate.verified || loading || Boolean(action)" :loading="action === 'enable'" @click="openEnable">启用公网管理</t-button>
            <t-button variant="text" :disabled="Boolean(action)" @click="submit('cancel')">取消验证</t-button>
          </div>
        </template>
        <template v-else-if="status?.editable">
          <t-tag theme="default" variant="light">未启用</t-tag>
          <p class="settings-hint">请先在 Cloudflare 准备管理域名、Access、TOTP、客户端证书和 Tunnel。导入只读取配置。</p>
          <form class="device" @submit.prevent="submit('import')">
            <label class="field">
              <span>管理主机名</span>
              <t-input v-model="host" placeholder="admin.example.com" :disabled="Boolean(action)" />
            </label>
            <label class="field">
              <span>Cloudflare 只读 API Token</span>
              <t-input v-model="token" type="password" autocomplete="off" :disabled="Boolean(action)" />
            </label>
            <template v-if="status.needsGithub">
              <label class="field"><span>公网 GitHub 管理员</span><t-input v-model="githubUser" /></label>
              <label class="field"><span>公网 GitHub OAuth Client ID</span><t-input v-model="githubClientId" /></label>
            </template>
            <p class="settings-hint muted">Token 仅用于本次请求。需要读取 Zone、DNS、客户端证书、WAF、Access 和 Tunnel。</p>
            <div class="settings-actions">
              <t-button type="submit" :disabled="!host.trim() || !token.trim() || (status.needsGithub && (!githubUser.trim() || !githubClientId.trim()))" :loading="action === 'import'">检测并导入</t-button>
              <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener noreferrer">创建 Cloudflare Token</a>
            </div>
          </form>
        </template>
        <t-button v-else-if="!loading" variant="outline" @click="refresh">重新读取</t-button>
      </t-card>
    </t-loading>
    <t-dialog :visible="Boolean(enableTarget)" header="验证所有者身份" role="dialog" aria-label="验证所有者身份" aria-modal="true"
      :confirm-btn="{ content: '确认启用公网管理', loading: action === 'enable', disabled: !/^\d{6}$/.test(ownerCode) }"
      :close-on-overlay-click="false" @confirm="submit('enable')" @close="closeEnable" @cancel="closeEnable">
      <form v-if="enableTarget" class="device" @submit.prevent="submit('enable')">
        <p>启用 {{ enableTarget.host }} 的公网管理入口。</p>
        <t-alert v-if="ownerError" theme="error" :message="ownerError" />
        <OwnerCodeField v-model="ownerCode" :disabled="Boolean(action)" />
      </form>
    </t-dialog>
  </div>
</template>
