<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { MessagePlugin, Space as TSpace, Table as TTable } from 'tdesign-vue-next'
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
const installing = ref(false)
const confirmation = ref(null)
const installError = ref('')
const ghcrDialog = ref(false)
const ghcrForm = ref({ username: '', token: '' })
const ghcrError = ref('')
const savingGhcr = ref(false)
const canSaveGhcr = computed(() => Boolean(ghcrForm.value.username.trim() && ghcrForm.value.token.trim()))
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
    if (info.value.status?.phase === 'running') {
      installing.value = true
      await followUpdate()
    }
  } catch (error) {
    if (error.status === 401) emit('unauthorized')
    else loadError.value = error.message
  }
}

async function checkPreview() {
  checking.value = true
  try {
    preview.value = await api('/api/updates/check-preview', {})
  } catch (error) {
    if (error.status === 401) emit('unauthorized')
    preview.value = { error: error.message }
  } finally {
    checking.value = false
  }
}

function closeGhcrDialog() {
  if (savingGhcr.value) return
  ghcrDialog.value = false
  ghcrForm.value = { username: '', token: '' }
  ghcrError.value = ''
}

async function saveGhcr() {
  if (savingGhcr.value || !canSaveGhcr.value) return
  savingGhcr.value = true
  ghcrError.value = ''
  try {
    const result = await api('/api/updates/ghcr-credentials', { repository: info.value.repository, ...ghcrForm.value })
    info.value.ghcrCredentialsConfigured = result.ghcrCredentialsConfigured
    preview.value = null
    savingGhcr.value = false
    closeGhcrDialog()
    MessagePlugin.success('已保存 GHCR 凭据，请检测最新版本验证读取。')
  } catch (error) {
    if (error.status === 401) emit('unauthorized')
    else ghcrError.value = error.message
  } finally {
    savingGhcr.value = false
    ghcrForm.value.token = ''
  }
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
    if (status?.phase === 'success' || status?.phase === 'error') {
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

onMounted(() => {
  const result = sessionStorage.getItem('prbeacon-update-result')
  if (result) {
    sessionStorage.removeItem('prbeacon-update-result')
    const status = JSON.parse(result)
    if (status.phase === 'success') MessagePlugin.success(status.message)
    if (status.phase === 'error') MessagePlugin.error(status.message)
  }
  refresh()
})
onUnmounted(() => { disposed = true })
</script>

<template>
  <section>
    <div class="page-heading">
      <div><h1>版本更新</h1><p v-if="info?.repository">更新源 {{ info.repository }}</p></div>
      <t-button href="/settings" variant="outline">配置更新源</t-button>
    </div>
    <t-alert v-if="loadError" theme="error" :message="loadError">
      <template #operation><t-button variant="text" @click="refresh">重试</t-button></template>
    </t-alert>
    <t-loading :loading="!info && !loadError" size="small">
      <t-space v-if="info" direction="vertical" style="width: 100%">
        <t-card title="当前运行">
          <template v-if="info.current">
            <t-tag>{{ info.current.tag.startsWith('test-pr-') ? '测试版' : info.current.tag.startsWith('preview-') ? '预览版' : info.current.tag }}</t-tag>
            <p><code class="commit">{{ info.current.sha }}</code></p>
          </template>
          <p v-else class="muted">当前安装包没有版本标识。</p>
          <t-alert v-if="installing || info.status" :theme="installing ? 'info' : info.status.phase === 'error' ? 'error' : 'success'"
            :message="installing ? '正在安装并验证版本。后台可能短暂断开。' : info.status.message" />
        </t-card>
        <t-alert v-if="!info.configured" theme="info" message="请先在「发布配置」设置 PRBeacon 更新源。" />
        <template v-else>
          <t-alert v-if="!info.canInstall" theme="info" message="当前启动方式支持检测。安装需使用 admin-service.mjs 启动后台。" />
          <t-card v-for="channel in channels" :key="channel.key" :title="channel.title">
            <template v-if="channel.key === 'preview'" #actions>
              <t-space>
                <t-button v-if="info.canConfigureGhcr" variant="outline" :disabled="checking || installing" @click="ghcrDialog = true">
                  {{ info.ghcrCredentialsConfigured ? '更新读取凭据' : '配置读取凭据' }}
                </t-button>
                <t-button variant="outline" :loading="checking" :disabled="installing" @click="checkPreview">检测最新版本</t-button>
              </t-space>
            </template>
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
                  <t-button v-if="info.canInstall && result.candidate.installable" class="install-button" theme="primary" :disabled="installing"
                    @click="confirmation = { channel: channel.key, candidate: result.candidate }">
                    下载并安装
                  </t-button>
                </div>
              </template>
              <p v-else class="muted">
                {{ result ? (channel.key === 'stable' ? '暂无可安装的正式版。' : 'GHCR 暂无已发布的预览构建。') : '点击「检测最新版本」查询默认分支的 GHCR 预览构建。' }}
              </p>
            </template>
          </t-card>
          <t-card title="测试版">
            <template #actions>
              <t-button variant="outline" :loading="checkingTests" @click="checkTests()">检查开放 PR</t-button>
            </template>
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
            <p v-else class="muted">点击「检查开放 PR」加载配置仓库中的 PR。</p>
            <div v-if="!testError && testBuilds && (testBuilds.page > 1 || testBuilds.hasNext)" class="release-actions test-pages">
              <t-button variant="outline" size="small" :disabled="checkingTests || testBuilds.page === 1"
                @click="checkTests(testBuilds.page - 1)">上一页</t-button>
              <span class="muted">第 {{ testBuilds.page }} 页</span>
              <t-button variant="outline" size="small" :disabled="checkingTests || !testBuilds.hasNext"
                @click="checkTests(testBuilds.page + 1)">下一页</t-button>
            </div>
          </t-card>
        </template>
      </t-space>
    </t-loading>
    <t-dialog :visible="ghcrDialog" :header="info?.ghcrCredentialsConfigured ? '更新 GHCR 读取凭据' : '配置 GHCR 读取凭据'"
      :confirm-btn="{ content: '保存凭据', loading: savingGhcr, disabled: !canSaveGhcr }"
      :close-on-overlay-click="false" @confirm="saveGhcr" @close="closeGhcrDialog" @cancel="closeGhcrDialog">
      <form v-if="ghcrDialog" class="device" @submit.prevent="saveGhcr">
        <p>{{ info?.repository }} 的私有 GHCR 预览包使用此凭据。保存后可检测读取权限。</p>
        <t-alert v-if="ghcrError" theme="error" :message="ghcrError" />
        <label class="field">GitHub 用户名
          <t-input v-model="ghcrForm.username" :disabled="savingGhcr" autocomplete="off" />
        </label>
        <label class="field">GitHub classic PAT（仅 read:packages）
          <t-input v-model="ghcrForm.token" type="password" :disabled="savingGhcr" autocomplete="new-password" />
        </label>
      </form>
    </t-dialog>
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
