<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { MessagePlugin, RadioGroup as TRadioGroup, Select as TSelect, Space as TSpace, Switch as TSwitch, Table as TTable } from 'tdesign-vue-next'
import { api } from '../api'
import { formatTime } from '../format'


const emit = defineEmits(['unauthorized'])
const channels = [
  { key: 'stable', title: '正式版' },
  { key: 'preview', title: '预览版' },
]
const comparison = {
  ahead: '候选版本较新', behind: '候选版本较旧', same: '与当前版本一致',
  diverged: '提交历史已分叉', unknown: '提交先后未知',
}
const comparisonTheme = { ahead: 'primary', diverged: 'warning', unknown: 'warning' }
const info = ref(null)
const ghcrDirectory = computed(() => {
  if (!info.value?.repository) return null
  const [owner, repository] = info.value.repository.toLowerCase().split('/')
  return `https://github.com/${owner}/${repository}/pkgs/container/${repository}`
})
const loadError = ref('')
const preview = ref(null)
const testBuilds = ref(null)
const testError = ref('')
const checkingTests = ref(false)
const testColumns = [
  { colKey: 'pull', title: '开放 PR', minWidth: 220 },
  { colKey: 'head', title: '当前提交', width: 135 },
  { colKey: 'artifact', title: 'Linux AMD64 安装包', minWidth: 220 },
]
const checking = ref(false)
const saving = ref(false)
const policy = ref({ enabled: false, channel: 'stable', minutes: 10 })
const channelOptions = channels.map(({ title, key }) => ({ label: title, value: key }))
const intervals = [10, 15, 30, 60].map(value => ({ value, label: '每 ' + value + ' 分钟' }))
const policyChanged = computed(() => Object.keys(policy.value).some(key => policy.value[key] !== info.value?.automatic?.[key]))
function applyPolicy({ enabled, channel, minutes }) {
  policy.value = { enabled, channel, minutes }
}
async function savePolicy() {
  if (saving.value || installing.value) return
  saving.value = true
  try {
    info.value.automatic = await api('/api/updates/automatic', {
      ...policy.value, enabled: policy.value.enabled ? '1' : '0', repository: info.value.repository,
    })
    applyPolicy(info.value.automatic)
    MessagePlugin.success(policy.value.enabled ? '自动更新已启用。' : '自动更新已关闭。')
  } catch (error) { failure(error) }
  finally { saving.value = false }
}
const installing = ref(false)
const confirmation = ref(null)
const installError = ref('')
watch(confirmation, () => {
  installError.value = ''
})

function closeConfirmation() {
  if (!installing.value) confirmation.value = null
}
const confirmationText = computed(() => {
  if (!confirmation.value) return ''
  const { candidate } = confirmation.value
  const current = info.value.current?.sha.slice(0, 12) ?? '版本未知'
  return `来源 ${info.value.repository}，当前提交 ${current} → 目标提交 ${candidate.sha.slice(0, 12)}。切换期间管理后台和公网服务可能短暂断开。`
})
let disposed = false

function failure(error) {
  if (error.status === 401) emit('unauthorized')
  else MessagePlugin.error(error.message)
}

async function refresh() {
  loadError.value = ''
  try {
    info.value = await api('/api/updates')
    if (info.value.automatic) applyPolicy(info.value.automatic)
    if (info.value.status?.phase === 'running') {
      installing.value = true
      await followUpdate()
    }
  } catch (error) {
    if (error.status === 401) emit('unauthorized')
    else loadError.value = error.message
  }
}

async function checkChannel(channel) {
  let result
  try {
    result = await api('/api/updates/check-' + channel, {})
  } catch (error) {
    if (error.status === 401) emit('unauthorized')
    result = { error: error.message }
  }
  if (channel === 'preview') preview.value = result
  else info.value.stable = result
}

async function checkNow() {
  if (checking.value || checkingTests.value || installing.value) return
  checking.value = true
  try {
    await Promise.all([checkChannel('stable'), checkChannel('preview'), checkTests(1)])
    if (disposed) return
    if (info.value.stable?.error || preview.value?.error || testError.value) {
      MessagePlugin.warning('部分版本信息读取失败，请查看对应提示。')
    } else {
      MessagePlugin.success('已刷新正式版、预览版和开放 PR 列表。')
    }
  } finally { checking.value = false }
}

async function checkTests(page = 1) {
  checkingTests.value = true
  testError.value = ''
  try {
    testBuilds.value = await api('/api/updates/test-builds?' + new URLSearchParams({ page }))
  } catch (error) {
    if (error.status === 401) emit('unauthorized')
    else testError.value = error.message
  } finally {
    checkingTests.value = false
  }
}

async function followUpdate() {
  // The admin process is restarted for the health check. Retry across that gap.
  const expires = Date.now() + 25 * 60 * 1000
  while (!disposed && Date.now() < expires) {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    if (disposed) return
    let status
    try {
      const response = await api('/api/updates/status')
      status = response.status
    } catch (error) {
      if (error.status === 401) {
        failure(error)
        return
      }
      continue
    }
    if (['success', 'error', 'deferred'].includes(status?.phase)) {
      sessionStorage.setItem('prbeacon-update-result', JSON.stringify(status))
      window.location.reload()
      return
    }
  }
  if (!disposed) {
    installing.value = false
    MessagePlugin.warning('更新状态暂时无法确认，请稍后刷新。')
  }
}

async function install() {
  if (!confirmation.value || installing.value) return
  const { channel, candidate } = confirmation.value
  installing.value = true
  installError.value = ''
  try {
    await api('/api/updates/install', { channel, selection: candidate.selection })
    confirmation.value = null
    await followUpdate()
  } catch (error) {
    installing.value = false
    if (confirmation.value && error.status !== 401) installError.value = error.message
    else failure(error)
  }
}

let statusTimer
async function refreshStatus() {
  if (document.hidden || !info.value?.automatic?.enabled || saving.value || installing.value || policyChanged.value) return
  try {
    const data = await api('/api/updates/status')
    if (disposed || saving.value || installing.value || policyChanged.value) return
    if (data.current?.sha !== info.value.current?.sha) return window.location.reload()
    info.value.automatic = data.automatic
    info.value.status = data.status
    if (data.status?.phase === 'running') {
      installing.value = true
      await followUpdate()
    }
  } catch (error) {
    // The supervisor may be replacing the admin process.
    if (error.status === 401) emit('unauthorized')
  }
}

onMounted(() => {
  statusTimer = setInterval(refreshStatus, 15000)
  const result = sessionStorage.getItem('prbeacon-update-result')
  if (result) {
    sessionStorage.removeItem('prbeacon-update-result')
    const status = JSON.parse(result)
    if (status.phase === 'success') MessagePlugin.success(status.message)
    if (status.phase === 'error') MessagePlugin.error(status.message)
  }
  refresh()
})
onUnmounted(() => { disposed = true; clearInterval(statusTimer) })
</script>

<template>
  <section>
    <div class="page-heading">
      <div><h1>版本更新</h1><p v-if="info?.repository">更新源 {{ info.repository }}</p></div>
      <t-space>
        <t-button href="/settings#update-source" variant="outline">配置更新源</t-button>
        <t-button theme="primary" :loading="checking" :disabled="!info?.configured || installing || checkingTests" @click="checkNow">立即检测</t-button>
      </t-space>
    </div>
    <t-alert v-if="loadError" theme="error" :message="loadError">
      <template #operation><t-button variant="text" @click="refresh">重试</t-button></template>
    </t-alert>
    <t-loading :loading="!info && !loadError" size="small">
      <t-space v-if="info" direction="vertical" style="width: 100%">
        <t-card title="当前运行">
          <template v-if="info.current">
            <t-tag>{{ info.current.tag.startsWith('test-pr-') ? '测试版' : info.current.tag.startsWith('preview-') ? '预览版' : info.current.tag }}</t-tag>
            <p>管理后台 <code class="commit">{{ info.current.sha }}</code></p>
            <p v-if="info.stack" class="muted">上传与预览服务沿用 <code>{{ info.stack.sha.slice(0, 12) }}</code>，本次仅更新后台。</p>
          </template>
          <p v-else class="muted">当前安装包没有版本标识。</p>
          <t-alert v-if="installing || info.status" :theme="installing ? 'info' : info.status.phase === 'error' ? 'error' : info.status.phase === 'deferred' ? 'warning' : 'success'"
            :message="installing ? '正在安装并验证版本。后台可能短暂断开。' : info.status.message" />
        </t-card>
        <t-alert v-if="!info.configured" theme="info" message="请先在「发布配置」设置 PRBeacon 更新源。" />
        <template v-else>
          <t-alert v-if="!info.canInstall" theme="info" message="当前启动方式支持检测。安装需使用 admin-service.mjs 启动后台。" />
          <t-card v-if="info.automatic" title="自动更新">
            <template #actions>
              <t-tag :theme="info.automatic.enabled && info.canSchedule ? 'success' : 'default'">
                {{ info.automatic.enabled ? (info.canSchedule ? '已开启' : '已暂停') : '已关闭' }}
              </t-tag>
            </template>
            <t-space break-line align="center">
              <label>自动安装 <t-switch v-model="policy.enabled" :disabled="saving || installing || (!info.canSchedule && !policy.enabled)" /></label>
              <t-radio-group v-model="policy.channel" :options="channelOptions" :disabled="saving || installing || !policy.enabled" />
              <t-select v-model="policy.minutes" :options="intervals" :disabled="saving || installing || !policy.enabled" />
              <t-button theme="primary" :loading="saving" :disabled="!policyChanged || installing" @click="savePolicy">保存设置</t-button>
            </t-space>
            <p v-if="!info.canSchedule" class="muted">自动更新需要新版监督进程、当前版本标识和签名公钥。仍可手动检测。</p>
            <p class="muted">仅自动安装验签通过且提交领先的版本。仅后台变更时保留运行中的容器，完整升级可能短暂中断服务。手动检测不会触发安装。</p>
            <p v-if="info.automatic.last" class="muted">上次自动检测 {{ formatTime(info.automatic.last.at) }} · {{ info.automatic.last.message }}</p>
            <p v-if="info.automatic.nextAt" class="muted">下次自动检测 {{ formatTime(info.automatic.nextAt) }}</p>
          </t-card>
          <t-card v-for="channel in channels" :key="channel.key" :title="channel.title">
            <template #actions>
              <t-button v-if="channel.key === 'preview' && info.canConfigureGhcr" variant="outline" :disabled="checking || installing" href="/settings#ghcr-credentials">
                {{ info.ghcrCredentialsConfigured ? '更新读取凭据' : '配置读取凭据' }}
              </t-button>
            </template>
            <p v-if="channel.key === 'preview' && ghcrDirectory" class="muted">
              GHCR 目录
              <a :href="ghcrDirectory" target="_blank" rel="noopener noreferrer">
                <code>ghcr.io/{{ info.repository.toLowerCase() }}</code> ↗
              </a>
            </p>
            <p v-if="channel.key === 'preview'" class="muted">
              GHCR 读取凭据
              <t-tag :theme="info.ghcrCredentialsConfigured ? 'success' : 'default'" variant="light">
                {{ info.ghcrCredentialsConfigured ? '已配置' : '未配置' }}
              </t-tag>
              · {{ checking ? '正在测试读取' : !preview ? '尚未测试读取' : preview.error ? '读取失败' : '读取成功' }}
            </p>
            <template v-for="result in [channel.key === 'stable' ? info.stable : preview]" :key="channel.key">
              <t-alert v-if="result?.error" theme="warning" :message="result.error" />
              <template v-else-if="result?.candidate">
                <div class="release-meta">
                  <strong>{{ channel.key === 'stable' ? result.candidate.tag : result.candidate.sha.slice(0, 12) }}</strong>
                  <t-tag :theme="comparisonTheme[result.candidate.comparison] ?? 'default'">
                    {{ comparison[result.candidate.comparison] }}
                  </t-tag>
                </div>
                <p><code class="commit">{{ result.candidate.sha }}</code></p>
                <p v-if="Number.isInteger(result.candidate.aheadBy) && Number.isInteger(result.candidate.behindBy)" class="muted">
                  相对当前提交，领先 {{ result.candidate.aheadBy }} 个，落后 {{ result.candidate.behindBy }} 个
                </p>
                <p v-if="result.candidate.comparison === 'unknown' && result.candidate.installable" class="muted">
                  GitHub 无法确认这两个提交的先后。确认目标 SHA 后，可以手动切换到此构建。
                </p>
                <p v-if="result.candidate.message" class="release-notes">{{ result.candidate.message }}</p>
                <p v-if="channel.key === 'stable' && result.candidate.notes" class="release-notes">{{ result.candidate.notes }}</p>
                <p v-if="result.candidate.publishedAt" class="muted">发布于 {{ new Date(result.candidate.publishedAt).toLocaleString() }}</p>
                <t-alert v-if="result.candidate.signatureStatus === 'key-missing'" theme="warning"
                  message="请先在服务器配置更新签名公钥 PRBEACON_UPDATE_PUBLIC_KEY_FILE。" />
                <t-alert v-else-if="result.candidate.signatureStatus === 'unsigned'" theme="warning"
                  message="该版本未提供发布签名，无法安装。" />
                <div class="release-actions">
                  <t-space>
                    <a v-if="result.candidate.compareUrl" :href="result.candidate.compareUrl" target="_blank" rel="noopener noreferrer">查看差异</a>
                    <a :href="result.candidate.commitUrl" target="_blank" rel="noopener noreferrer">查看提交</a>
                  </t-space>
                  <t-button v-if="info.canInstall && result.candidate.installable" class="install-button" theme="primary" :disabled="installing || checking"
                    @click="confirmation = { channel: channel.key, candidate: result.candidate }">
                    下载并安装
                  </t-button>
                </div>
              </template>
              <p v-else class="muted">
                {{ result ? (channel.key === 'stable' ? '暂无可安装的正式版。' : 'GHCR 暂无已发布的预览构建。') : '点击「立即检测」查询默认分支的 GHCR 预览构建。' }}
              </p>
            </template>
          </t-card>
          <t-card title="测试版">
            <p class="muted">下载开放 PR 当前提交的安装 ZIP，在独立环境试装。</p>
            <t-alert v-if="testError" theme="warning" :message="testError" />
            <t-table v-else-if="testBuilds" row-key="number" :data="testBuilds.pulls" :columns="testColumns"
              :loading="checkingTests" table-layout="auto">
              <template #pull="{ row }">
                <a :href="row.url" target="_blank" rel="noopener noreferrer">PR #{{ row.number }} ↗</a>
                <div class="pr-title">{{ row.title }}</div>
              </template>
              <template #head="{ row }">
                <a :href="row.url + '/commits/' + row.sha" target="_blank" rel="noopener noreferrer" :title="row.sha">
                  <code>{{ row.sha.slice(0, 12) }}</code>
                </a>
              </template>
              <template #artifact="{ row }">
                <template v-if="row.build">
                  <a :href="row.build.url" target="_blank" rel="noopener noreferrer">下载 ZIP ↗</a>
                  <small class="muted cell-secondary">到期 {{ formatTime(row.build.expiresAt) }}</small>
                </template>
                <span v-else-if="row.error" class="muted">{{ row.error }}</span>
                <span v-else class="muted">当前提交暂无安装包</span>
              </template>
              <template #empty><p class="muted">这一页没有开放 PR。</p></template>
            </t-table>
            <p v-else class="muted">点击页面顶部的「立即检测」加载配置仓库中的 PR。</p>
            <div v-if="!testError && testBuilds && (testBuilds.page > 1 || testBuilds.hasNext)" class="release-actions test-pages">
              <t-button variant="outline" size="small" :disabled="checking || checkingTests || testBuilds.page === 1"
                @click="checkTests(testBuilds.page - 1)">上一页</t-button>
              <span class="muted">第 {{ testBuilds.page }} 页</span>
              <t-button variant="outline" size="small" :disabled="checking || checkingTests || !testBuilds.hasNext"
                @click="checkTests(testBuilds.page + 1)">下一页</t-button>
            </div>
          </t-card>
        </template>
      </t-space>
    </t-loading>
    <t-dialog :visible="Boolean(confirmation)" header="安装此版本"
      :confirm-btn="{ content: '下载并安装', loading: installing }"
      :close-on-overlay-click="false" @confirm="install" @close="closeConfirmation" @cancel="closeConfirmation">
      <form v-if="confirmation" class="device" @submit.prevent="install">
        <p>{{ confirmationText }}</p>
        <t-alert v-if="installError" theme="error" :message="installError" />
      </form>
    </t-dialog>
  </section>
</template>

<style scoped>
.release-meta { display: flex; align-items: center; gap: 12px; }
.release-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.install-button { margin-inline-start: auto; }
.commit { overflow-wrap: anywhere; }
.test-pages { margin-top: 12px; }
.pr-title { overflow-wrap: anywhere; }
.release-notes { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
