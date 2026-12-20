<script setup>
import { computed, nextTick, onMounted, reactive, ref } from 'vue'
import { Checkbox as TCheckbox, Form as TForm, FormItem as TFormItem, InputNumber as TInputNumber, MessagePlugin, TagInput as TTagInput, Textarea as TTextarea } from 'tdesign-vue-next'
import { api, runJob } from '../api'
import { formatTime } from '../format'


const emit = defineEmits(['unauthorized'])
const config = ref(null)
const form = reactive({ domain: '', previewDomain: '', repositories: [] })
const repositoryDraft = ref('')
const repositoryError = ref('')
const repositoryName = /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i
const dns = reactive({ dnsKey: '', dnsSecret: '', terms: false })
const workers = computed(() => config.value?.cloudflare?.workers)
const cloudflare = reactive({ token: '', zone: '', terms: false })
const cam = reactive({ uin: '', domains: '' })
const busy = ref('')
const error = ref('')
const diagnostics = ref([])
const diagnosticLabels = { OK: '正常', INFO: '信息', WARN: '提示', FAIL: '异常' }
const diagnosticThemes = { OK: 'success', INFO: 'default', WARN: 'warning', FAIL: 'danger' }
const ratePolicy = reactive({})
const updateRepository = ref('')
const updateTarget = ref(null)
const updateError = ref('')
const ghcrForm = reactive({ username: '', token: '' })
const canSaveGhcr = computed(() => Boolean(config.value?.updateSource?.repository &&
  ghcrForm.username.trim() && ghcrForm.token.trim() && !busy.value))

async function refreshUsage() {
  if (busy.value) return
  busy.value = 'worker-usage'
  try {
    config.value.cloudflare.workers = await api('/api/worker-usage', {})
  } catch (failure) { handle(failure) }
  finally { busy.value = '' }
}

async function saveGhcr() {
  if (!canSaveGhcr.value) return
  busy.value = 'ghcr-credentials'
  try {
    const result = await api('/api/updates/ghcr-credentials', {
      repository: config.value.updateSource.repository, ...ghcrForm,
    })
    config.value.updateSource.ghcrCredentialsConfigured = result.ghcrCredentialsConfigured
    MessagePlugin.success('已保存 GHCR 凭据，请返回版本更新检测读取。')
  } catch (failure) {
    handle(failure)
  } finally {
    ghcrForm.username = ''
    ghcrForm.token = ''
    busy.value = ''
  }
}

function requestUpdateSource() {
  updateTarget.value = updateRepository.value.trim()
  updateError.value = ''
}

function closeUpdateSource() {
  if (busy.value) return
  updateTarget.value = null
}
const changing = ref(false)
const separateUpload = ref(false)
const certificateFeedback = ref(null)
const normalized = (value) => value.trim().toLowerCase()
const domainsChanged = computed(() => config.value && (
  normalized(form.previewDomain) !== config.value.previewDomain || normalized(form.domain) !== config.value.domain
))
const repositoriesChanged = computed(() => config.value && (
  Boolean(repositoryDraft.value.trim()) || form.repositories.join('\n') !== config.value.repositories
))

const plan = computed(() => {
  const preview = normalized(form.previewDomain)
  const upload = normalized(form.domain) || preview
  if (!preview) return []
  return [
    { label: 'CI 上传地址', address: `https://upload.${upload}`, detail: '将此地址填入 PREVIEW_UPLOAD_URL。' },
    workers.value ? { label: '预览地址示例', address: `pr-1.org-repo.${preview}`, detail: 'PR 与手动站点按完整域名绑定。' } : { label: 'PR 预览域名', address: `*.preview.${preview}`, detail: `例如 pr-1-r123.preview.${preview}` },
  ]
})
const resources = computed(() => {
  const ids = [...new Set(cam.domains.trim().split(/[\s,，]+/))]
  if (!/^\d+$/.test(cam.uin.trim()) || ids.length > 2 || !ids.every((value) => /^\d+$/.test(value))) return []
  return ids.map((id) => `qcs::dnspod::uin/${cam.uin.trim()}:domain/${id}`)
})
const policy = computed(() => JSON.stringify({
  version: '2.0',
  statement: [
    { effect: 'allow', action: ['dnspod:DescribeDomainList'], resource: ['*'] },
    { effect: 'allow', action: ['dnspod:DescribeRecordList', 'dnspod:CreateRecord', 'dnspod:DeleteRecord'], resource: resources.value },
  ],
}, null, 2))

function update(fields) {
  config.value = fields
  Object.assign(ratePolicy, fields.ratePolicy)
  updateRepository.value = fields.updateSource?.repository ?? ''
  Object.assign(form, { domain: fields.domain, previewDomain: fields.previewDomain, repositories: fields.repositories.split(/\s+/).filter(Boolean) })
  separateUpload.value = Boolean(fields.domain)
  repositoryDraft.value = ''
  repositoryError.value = ''
}

function addRepositories(input) {
  const names = input.split(/[\s,，]+/).filter(Boolean)
  const invalid = names.find((name) => !repositoryName.test(name))
  if (invalid) {
    repositoryError.value = `「${invalid}」不是有效的 GitHub 仓库（owner/repo）。`
    return false
  }
  const next = new Map(form.repositories.map((name) => [name.toLowerCase(), name]))
  for (const name of names) if (!next.has(name.toLowerCase())) next.set(name.toLowerCase(), name)
  if (next.size > 50) {
    repositoryError.value = '最多填写 50 个 GitHub 仓库。'
    return false
  }
  form.repositories = [...next.values()]
  repositoryDraft.value = ''
  repositoryError.value = ''
  return true
}

function changeRepositoryDraft(value, { trigger }) {
  if (trigger === 'blur' || trigger === 'enter') return
  repositoryDraft.value = value
  repositoryError.value = ''
}

function changeRepositories(value, { trigger }) {
  if (trigger === 'enter') return
  form.repositories = value
  repositoryError.value = ''
}

function pasteRepositories({ e, pasteValue }) {
  if (!/[\n\r,，]/.test(pasteValue)) return
  e.preventDefault()
  addRepositories([repositoryDraft.value, pasteValue].join('\n'))
}

async function load() {
  try {
    update(await api('/api/config'))
    await nextTick()
    const anchor = window.location.hash.slice(1)
    if (['update-source', 'ghcr-credentials'].includes(anchor)) {
      const target = document.getElementById(anchor)
      target?.scrollIntoView({ block: 'start' })
      target?.focus({ preventScroll: true })
    }
  } catch (failure) {
    if (failure.status === 401) emit('unauthorized')
    else error.value = failure.message
  }
}

function handle(failure) {
  if (failure.status === 401) emit('unauthorized')
  else MessagePlugin.error(failure.message)
}

async function action(name, values = {}) {
  if (busy.value) return
  error.value = ''
  busy.value = name
  if (name === 'save' || name === 'enable-renewal') certificateFeedback.value = null
  try {
    const state = await runJob(name, values)
    if (name === 'save') update(state)
    else config.value = state
    if (name === 'save-rate-policy') Object.assign(ratePolicy, state.ratePolicy)
    const feedback = state.result?.message || '操作完成。'
    if (name === 'status') {
      diagnostics.value = state.result?.diagnostics ?? []
      return
    }
    if (name === 'enable-renewal') {
      cancelCredentials()
      certificateFeedback.value = { theme: state.dnsVerified ? 'success' : 'warning', message: feedback }
      if (!state.dnsVerified) {
        MessagePlugin.warning(feedback)
        return
      }
    }
    if (name === 'save-cloudflare') Object.assign(cloudflare, { token: '', zone: '', terms: false })
    MessagePlugin.success(feedback)
  } catch (failure) {
    if (name === 'enable-renewal' && failure.status !== 401) {
      certificateFeedback.value = { theme: 'error', message: failure.message }
    }
    handle(failure)
    try {
      config.value = await api('/api/config')
      if (name === 'enable-renewal' && config.value.renewal && !changing.value) cancelCredentials()
    } catch {}
  } finally {
    busy.value = ''
  }
}

async function saveUpdateSource() {
  if (busy.value || updateTarget.value === null) return
  busy.value = 'update-source'
  updateError.value = ''
  try {
    config.value.updateSource = await api('/api/updates/source', {
      repository: updateTarget.value,
    })
    updateRepository.value = config.value.updateSource.repository
    updateTarget.value = null
    MessagePlugin.success('已保存更新源。')
  } catch (failure) {
    if (updateTarget.value !== null && failure.status !== 401) updateError.value = failure.message
    else handle(failure)
  } finally {
    busy.value = ''
  }
}

function save() {
  if (!form.previewDomain.trim()) {
    MessagePlugin.warning('请填写 PR 预览根域名。')
    return
  }
  if (!addRepositories(repositoryDraft.value)) return
  action('save', { ...form, repositories: form.repositories.join('\n') })
}

function bindCertificate() {
  if (domainsChanged.value || !config.value.previewDomain) {
    MessagePlugin.warning('请先保存域名配置。')
    return
  }
  if (!config.value.renewal && !dns.terms) {
    MessagePlugin.warning('请确认 Let’s Encrypt 服务条款。')
    return
  }
  if (Boolean(dns.dnsKey) !== Boolean(dns.dnsSecret) ||
      (!config.value.renewal && !dns.dnsKey)) {
    MessagePlugin.warning('请同时填写 Secret ID 和 Secret Key。')
    return
  }
  action('enable-renewal', { dnsKey: dns.dnsKey, dnsSecret: dns.dnsSecret, terms: dns.terms ? 'yes' : '' })
}

function cancelCredentials() {
  changing.value = false
  Object.assign(dns, { dnsKey: '', dnsSecret: '', terms: false })
}

async function copy(text, label) {
  try {
    await navigator.clipboard.writeText(text)
    MessagePlugin.success(`已复制${label}。`)
  } catch {
    MessagePlugin.error(`无法访问剪贴板，请手动复制${label}。`)
  }
}

onMounted(load)
</script>

<template>
  <section>
    <div class="page-heading">
      <div><h1>发布配置</h1><p>管理仓库接入范围、域名、证书和预览服务。</p></div>
    </div>
    <t-alert v-if="error" theme="error" :message="error" />
    <template v-if="config">
      <t-alert v-if="config.configError" theme="error" :message="config.configError" />
      <div class="settings-grid">
        <t-card title="域名与仓库" :bordered="false">
          <t-form :data="form" label-align="top" :disabled="Boolean(busy)" @submit="save">
            <t-form-item label="PR 预览根域名" name="previewDomain" required tips="只填写域名，例如 example.com。">
              <t-input v-model="form.previewDomain" placeholder="example.com" />
            </t-form-item>
            <t-form-item label="上传根域名" name="domain">
              <div class="domain-option">
                <t-checkbox v-model="separateUpload" @change="(enabled) => { if (!enabled) form.domain = '' }">使用单独的上传根域名</t-checkbox>
                <t-input v-if="separateUpload" v-model="form.domain" aria-label="单独的上传根域名" placeholder="例如 example.net" />
                <small class="muted">默认使用 PR 预览根域名，上传地址自动加上 <code>upload.</code>。</small>
              </div>
            </t-form-item>
            <dl v-if="plan.length" class="domain-addresses" aria-label="生成的服务地址">
              <div v-for="{ label, address, detail } in plan" :key="label">
                <dt>{{ label }}</dt>
                <dd>
                  <code>{{ address }}</code>
                  <t-button v-if="label === 'CI 上传地址'" type="button" size="small" variant="text" @click="copy(address, '上传地址')">复制地址</t-button>
                </dd>
                <dd class="muted">{{ detail }}</dd>
              </div>
            </dl>
            <t-form-item label="允许发布的 GitHub 仓库（可选）" name="repositories">
              <div class="owner-field">
                <t-tag-input :value="form.repositories" :input-value="repositoryDraft" excess-tags-display-type="break-line"
                  :disabled="Boolean(busy)" :status="repositoryError ? 'error' : 'default'"
                  :input-props="{ 'aria-label': 'GitHub 仓库', autocomplete: 'off' }"
                  placeholder="输入 GitHub 仓库（owner/repo）" @input-change="changeRepositoryDraft" @change="changeRepositories"
                  @enter="(_, { inputValue }) => addRepositories(inputValue)" @paste="pasteRepositories">
                  <template #tag="{ value }">
                    <a class="owner-link" :href="'https://github.com/' + value.split('/').map(encodeURIComponent).join('/')"
                      :aria-label="`在 GitHub 上查看 ${value}（新标签页）`" target="_blank" rel="noopener noreferrer" @click.stop>{{ value }} ↗</a>
                  </template>
                </t-tag-input>
                <small v-if="repositoryError" class="owner-error" role="alert">{{ repositoryError }}</small>
                <small v-else class="muted">按 Enter 添加，每个公开仓库需单独登记。留空关闭全部 CI 上传，仍可使用手动站点。</small>
              </div>
            </t-form-item>
            <div class="settings-actions">
              <t-button type="submit" :loading="busy === 'save'" :disabled="Boolean(busy && busy !== 'save')">保存配置</t-button>
              <small v-if="domainsChanged || repositoriesChanged" class="muted">有未保存的更改</small>
            </div>
          </t-form>
        </t-card>

        <t-card title="DNS 和 HTTPS" :bordered="false">
          <dl class="details certificate">
            <dt>DNSPod 密钥</dt><dd><t-tag :theme="config.renewal ? 'success' : 'default'" variant="light">{{ config.renewal ? '已配置' : '未配置' }}</t-tag></dd>
            <dt>公网 DNS</dt><dd><t-tag :theme="config.dnsVerified ? 'success' : 'default'" variant="light">{{ config.dnsVerified ? '已验证' : '待验证' }}</t-tag></dd>
            <dt>待应用的 HTTPS 证书</dt><dd><t-tag :theme="config.certificateError ? 'warning' : config.certificate ? 'success' : 'default'" variant="light">{{ config.certificateError ? '需要重新绑定' : config.certificate ? '已验证' : '未签发' }}</t-tag>
              <small v-if="config.certificateExpiresAt" class="muted certificate-expiry">有效至 {{ formatTime(config.certificateExpiresAt) }}</small>
            </dd>
            <dt>已保存的域名</dt><dd><t-tag :theme="config.activeDomain ? 'success' : 'default'" variant="light">{{ config.activeDomain ? '已应用' : '未应用' }}</t-tag></dd>
            <template v-if="config.certificateEmail"><dt>证书联系邮箱</dt><dd>{{ config.certificateEmail }}</dd></template>
          </dl>
          <p v-if="config.activeNames?.length && !config.activeDomain" class="settings-hint muted">
            当前仍在使用 <code>{{ config.activeNames.join('、') }}</code>。新域名通过验证并应用后才会切换。
          </p>
          <t-alert v-if="domainsChanged || !config.previewDomain" theme="info" message="先保存域名与仓库，再配置 DNS 和证书。" />
          <t-alert v-else-if="!config.certificateEmail" theme="warning" message="请先在服务器设置证书联系邮箱。" />
          <template v-else>
            <p class="settings-hint muted">后台自动创建或复用 DNS 记录，并通过 Let’s Encrypt 签发证书。遇到冲突会停止。</p>
            <details class="cam">
              <summary>DNSPod 设置指引与权限策略</summary>
              <ol class="settings-guide">
                <li>在 <a href="https://console.cloud.tencent.com/cns" target="_blank" rel="noopener noreferrer">DNSPod 控制台</a>确认域名已托管，并复制域名 ID。使用两个根域名时需分别授权。</li>
                <li>在 <a href="https://console.cloud.tencent.com/cam/user" target="_blank" rel="noopener noreferrer">CAM 用户</a>创建专用编程子用户，进入子用户详情的「API 密钥」创建凭据。</li>
                <li>用下方工具生成策略，在 <a href="https://console.cloud.tencent.com/cam/policy" target="_blank" rel="noopener noreferrer">CAM 策略</a>创建并关联到该子用户。</li>
              </ol>
              <label class="field">腾讯云主账号 UIN<t-input v-model="cam.uin" placeholder="从腾讯云账号信息复制" /></label>
              <label class="field">DNSPod 域名 ID<t-input v-model="cam.domains" placeholder="两个 ID 用逗号分隔" /></label>
              <t-textarea v-if="resources.length" :model-value="policy" :autosize="{ minRows: 5, maxRows: 8 }" readonly />
              <t-button variant="outline" :disabled="!resources.length" @click="copy(policy, ' CAM 策略')">复制策略</t-button>
            </details>
            <t-alert v-if="config.certificateError" theme="warning" :message="config.certificateError" />
            <t-alert v-if="certificateFeedback" :theme="certificateFeedback.theme" :message="certificateFeedback.message" />
            <t-form :data="dns" label-align="top" :disabled="Boolean(busy)" @submit="bindCertificate">
              <template v-if="!config.renewal || changing">
                <t-form-item label="腾讯云 Secret ID" name="dnsKey" :required="!config.renewal"><t-input v-model="dns.dnsKey" type="password" autocomplete="new-password" :placeholder="config.renewal ? '已保存，留空沿用' : ''" /></t-form-item>
                <t-form-item label="腾讯云 Secret Key" name="dnsSecret" :required="!config.renewal"><t-input v-model="dns.dnsSecret" type="password" autocomplete="new-password" :placeholder="config.renewal ? '已保存，留空沿用' : ''" /></t-form-item>
              </template>
              <t-form-item v-if="!config.renewal">
                <t-checkbox v-model="dns.terms">同意 <a href="https://letsencrypt.org/repository/" target="_blank" rel="noopener noreferrer">Let’s Encrypt 服务条款</a></t-checkbox>
              </t-form-item>
              <div class="settings-actions">
                <t-button type="submit" :loading="busy === 'enable-renewal'" :disabled="Boolean(busy && busy !== 'enable-renewal')">
                  {{ changing ? '保存凭据并检查' : config.dnsVerified && config.certificate && !config.certificateError ? '重新检查 DNS 和证书' : '配置解析并绑定证书' }}
                </t-button>
                <t-button v-if="config.renewal && !changing" type="button" variant="text" @click="changing = true">更新 DNSPod 密钥</t-button>
                <t-button v-if="changing" type="button" variant="text" @click="cancelCredentials">取消</t-button>
              </div>
            </t-form>
          </template>
        </t-card>
      </div>
      <t-card title="Cloudflare 预览域名" :bordered="false" class="service-card">
        <template v-if="workers">
          <p class="settings-hint muted">PR 和手动站点共用 {{ workers.service }}。每个新地址绑定一个域名，更新时复用。删除或到期下线满 24 小时后按小时检查解绑，期间重新部署可复用原地址。</p>
          <div class="settings-actions">
            <t-tag :theme="workers.domainWarning ? 'warning' : 'default'">区域域名 {{ workers.domains ?? '未知' }} / {{ workers.domainLimit }}</t-tag>
            <t-tag :theme="workers.requestWarning ? 'warning' : 'default'">账户今日请求 {{ workers.requests ?? '未知' }} / {{ workers.requestLimit }}</t-tag>
            <t-tag :theme="workers.certificateWarning ? 'warning' : 'default'">高级证书 {{ workers.certificateUsed == null ? '未知' : workers.certificateUsed + ' / ' + workers.certificateLimit }}</t-tag>
            <t-button variant="outline" size="small" :loading="busy === 'worker-usage'" :disabled="Boolean(busy) || !config.cloudflare.enabled" @click="refreshUsage">刷新用量</t-button>
            <span class="muted">每小时同步 · 请求量按 UTC 日估算</span>
          </div>
          <t-alert v-if="workers.domainWarning || workers.requestWarning" theme="warning" message="Workers 用量已达免费额度的 80% 或以上。域名满额时暂停新建，请求耗尽后访问可能中断。不会自动升级。" />
          <t-alert v-if="workers.certificateWarning" theme="warning" message="高级证书用量已达配额的 80% 或以上，请在 Cloudflare 核对证书归属。" />
          <p v-if="workers.certificateUsed == null" class="muted">证书用量暂不可用，请检查只读监测配置或刷新用量。</p>
          <p v-else-if="workers.residualCertificates" class="muted">有 {{ workers.residualCertificates }} 个已解绑地址仍有匹配证书，请在 Cloudflare 核对。系统不会删除证书。</p>
          <p v-if="workers.domains == null || workers.requests == null" class="muted">统计未同步或权限不足，请检查域名读取和账户分析权限。</p>
        </template>
        <p v-else class="settings-hint muted">每个仓库首次发布时自动配置通配解析和证书，例如 <code>pr-4.owner-repo.{{ config.previewDomain || 'example.com' }}</code>。预览别名沿用原设置。</p>
        <div class="settings-actions">
          <t-tag :theme="config.cloudflare?.tokenConfigured ? 'success' : 'default'" variant="light">{{ config.cloudflare?.tokenConfigured ? 'Token 已配置' : 'Token 未配置' }}</t-tag>
          <t-tag v-if="config.cloudflare?.enabled" theme="success" variant="light">{{ config.cloudflare.root }} 已启用</t-tag>
          <t-tag v-if="config.cloudflare?.tunnel" theme="primary" variant="light">Tunnel 模式</t-tag>
          <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener noreferrer">创建 Cloudflare API Token</a>
        </div>
        <p v-if="workers" class="settings-hint muted">仅授权目标账户的 Workers 域名管理、账户分析读取，以及预览区域和 DNS 读取。无需购买 ACM。</p>
        <p v-else class="settings-hint muted">授权范围限于预览区域。直连需 DNS 编辑权限，Tunnel 通配模式需 DNS 编辑和证书读取权限。复用已有证书，不自动订购。</p>
        <t-form :data="cloudflare" label-align="top" :disabled="Boolean(busy)" @submit="action('save-cloudflare', { ...cloudflare, terms: cloudflare.terms ? 'yes' : '' })">
          <t-form-item label="Cloudflare API Token" name="token" :required="!config.cloudflare?.tokenConfigured">
            <t-input v-model="cloudflare.token" type="password" autocomplete="new-password" :placeholder="config.cloudflare?.tokenConfigured ? '已配置，留空沿用' : '粘贴 API Token'" />
          </t-form-item>
          <t-form-item label="Cloudflare Zone ID（可选）" name="zone">
            <t-input v-model.trim="cloudflare.zone" :placeholder="config.cloudflare?.zoneId || '留空时按预览根域名自动查找'" />
          </t-form-item>
          <t-form-item v-if="!config.cloudflare?.tunnel && config.cloudflare?.root !== config.previewDomain">
            <t-checkbox v-model="cloudflare.terms">同意 <a href="https://letsencrypt.org/repository/" target="_blank" rel="noopener noreferrer">Let’s Encrypt 服务条款</a></t-checkbox>
          </t-form-item>
          <t-button type="submit" :loading="busy === 'save-cloudflare'" :disabled="!config.activeNames?.length || domainsChanged || Boolean(busy)">保存 Cloudflare 配置</t-button>
        </t-form>
      </t-card>
      <t-card v-if="config.ratePolicy" title="访问与上传限额" :bordered="false" class="service-card">
        <t-form :data="ratePolicy" label-align="top" :disabled="Boolean(busy)" @submit="action('save-rate-policy', ratePolicy)">
          <t-form-item label="每个 IP 对同一 PR 的每日页面访问" name="previewPerIpDay" tips="同一个 PR 的预览别名共用额度。">
            <t-input-number v-model="ratePolicy.previewPerIpDay" :min="0" :max="1000000" :step="1" />
          </t-form-item>
          <t-form-item label="每个 PR 每小时的页面访问总量" name="previewPerPrHour" tips="合计所有 IP 的页面访问。填 0 可关闭此上限。">
            <t-input-number v-model="ratePolicy.previewPerPrHour" :min="0" :max="1000000" :step="1" />
          </t-form-item>
          <t-form-item label="每日上传上限" name="uploadsPerOwnerDay" tips="GitHub 按所属方共享额度；管理员手动上传使用独立的一份同额额度，互不占用。">
            <t-input-number v-model="ratePolicy.uploadsPerOwnerDay" :min="0" :max="1000000" :step="1" />
          </t-form-item>
          <p class="settings-hint muted">按 UTC 整点或零点重置。0 表示关闭。JS、CSS 和图片不占页面额度。</p>
          <t-button type="submit" :loading="busy === 'save-rate-policy'">保存限额</t-button>
        </t-form>
      </t-card>
      <t-card id="update-source" tabindex="-1" title="PRBeacon 更新源" :bordered="false" class="service-card">
        <t-form :data="{ repository: updateRepository }" label-align="top" :disabled="Boolean(busy)" @submit="requestUpdateSource">
          <t-form-item label="GitHub 仓库" name="repository" tips="正式版读取 Releases，预览版读取同名 GHCR 包，测试版查询开放 PR 和 Actions 安装包。请选择你信任的 PRBeacon 发布仓库。">
            <t-input v-model="updateRepository" placeholder="owner/repo" />
          </t-form-item>
          <p class="settings-hint muted">{{ config.updateSource?.fallback ? `清空后恢复启动配置中的 ${config.updateSource.fallback}。` : '清空后停用版本检测。' }}</p>
          <div class="settings-actions">
            <t-button type="submit" :loading="busy === 'update-source'">保存更新源</t-button>
            <t-button href="/updates" variant="outline">查看版本更新</t-button>
          </div>
        </t-form>
      </t-card>
      <t-card id="ghcr-credentials" tabindex="-1" title="GHCR 读取凭据（可选）" :bordered="false" class="service-card">
        <p class="settings-hint muted">公开包无需配置。私有包使用当前更新源对应的 GitHub classic PAT，仅需 read:packages 权限。</p>
        <p>读取凭据 <t-tag :theme="config.updateSource?.ghcrCredentialsConfigured ? 'success' : 'default'" variant="light">
          {{ config.updateSource?.ghcrCredentialsConfigured ? '已配置' : '未配置' }}
        </t-tag></p>
        <t-alert v-if="!config.updateSource?.repository" theme="info" message="请先保存 PRBeacon 更新源。" />
        <t-form :data="ghcrForm" label-align="top" :disabled="Boolean(busy) || !config.updateSource?.repository" @submit="saveGhcr">
          <t-form-item label="GitHub 用户名" name="username">
            <t-input v-model="ghcrForm.username" autocomplete="off" />
          </t-form-item>
          <t-form-item label="GitHub classic PAT（仅 read:packages）" name="token" tips="凭据仅保存在服务器，不会回显。留空不会覆盖已有凭据。">
            <t-input v-model="ghcrForm.token" type="password" autocomplete="new-password" />
          </t-form-item>
          <div class="settings-actions">
            <t-button type="submit" :disabled="!canSaveGhcr" :loading="busy === 'ghcr-credentials'">保存读取凭据</t-button>
            <t-button href="/updates" variant="outline">返回版本更新</t-button>
          </div>
        </t-form>
      </t-card>
      <t-card title="服务控制" :bordered="false" class="service-card">
        <p v-if="!diagnostics.length" class="settings-hint muted">确认公网 DNS 和证书就绪后应用配置。域名切换通过健康检查才会生效。</p>
        <dl v-else class="details" aria-live="polite">
          <template v-for="check in diagnostics" :key="check.name">
            <dt>{{ check.name }}</dt>
            <dd><t-tag variant="light" :theme="diagnosticThemes[check.state]">{{ diagnosticLabels[check.state] }}</t-tag> {{ check.message }}</dd>
          </template>
        </dl>
        <div class="dialog-actions">
          <t-button :disabled="!config.certificate || (config.certificateError && !config.activeDomain) || domainsChanged || repositoriesChanged || Boolean(busy)" @click="action('apply')">应用配置并启动</t-button>
          <t-button variant="outline" :disabled="!config.activeNames?.length || Boolean(busy)" @click="action('restart')">重启服务</t-button>
          <t-button variant="outline" :loading="busy === 'status'" :disabled="Boolean(busy)" @click="action('status')">运行诊断</t-button>
        </div>
      </t-card>
    </template>
    <div v-else-if="!error" class="loading-area"><t-loading text="正在加载配置" /></div>
    <t-dialog :visible="updateTarget !== null" header="确认更新源" role="dialog" aria-label="确认更新源" aria-modal="true"
      :confirm-btn="{ content: '确认保存', loading: busy === 'update-source' }"
      :close-on-overlay-click="false" @confirm="saveUpdateSource" @close="closeUpdateSource" @cancel="closeUpdateSource">
      <form v-if="updateTarget !== null" class="device" @submit.prevent="saveUpdateSource">
        <p>{{ updateTarget ? '将更新源改为 ' + updateTarget + '。' : '将清除自定义更新源。' }}</p>
        <t-alert v-if="updateError" theme="error" :message="updateError" />
      </form>
    </t-dialog>
  </section>
</template>
