<script setup>
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { api } from './api'
import AuthyLogin from './AuthyLogin.vue'
const Previews = defineAsyncComponent(() => import('./pages/Previews.vue'))
const Projects = defineAsyncComponent(() => import('./pages/Projects.vue'))
const Settings = defineAsyncComponent(() => import('./pages/Settings.vue'))
const Updates = defineAsyncComponent(() => import('./pages/Updates.vue'))
const Accounts = defineAsyncComponent(() => import('./pages/Accounts.vue'))
const AdminAccess = defineAsyncComponent(() => import('./pages/AdminAccess.vue'))
const pages = [
  { path: '/previews', title: '部署预览', icon: '▦', component: Previews },
  { path: '/projects', title: '项目管理', icon: '▤', component: Projects },
  { path: '/settings', title: '发布配置', ownerOnly: true, icon: '⚙', component: Settings },
  { path: '/accounts', title: '账号与审计', icon: '♙', ownerOnly: true, localOnly: true, component: Accounts },
  { path: '/admin-access', ownerOnly: true, title: '管理访问', icon: '⌑', component: AdminAccess },
  { path: '/updates', title: '版本更新', ownerOnly: true, icon: '↑', component: Updates },
]

const user = ref('')
const flow = ref(null)
const ready = ref(false)
const setup = ref(false)
const method = ref('')
const role = ref('owner')
const pendingPublicActivation = ref(false)
const cloudflareAccess = ref(false)
const copied = ref(false)
const starting = ref(false)
const error = ref('')
const location = ref(window.location.pathname)
let pollTimer
let polling = false
let updateTimer
let sessionTimer
let sessionExpiresAt = 0
const stableUpdate = ref('')
const availablePages = computed(() => pages.filter((page) =>
  (!page.ownerOnly || role.value === 'owner') &&
  (!page.localOnly || method.value === 'authy') &&
  (page.path !== '/admin-access' || method.value !== 'cloudflare-access')))
const page = computed(() => availablePages.value.find(({ path }) => path === location.value) ?? pages[0])
const githubDevice = 'https://github.com/login/device'

function navigate(event, path) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  if (path === location.value) return
  window.history.pushState({}, '', path)
  location.value = path
}

function syncLocation() {
  location.value = window.location.pathname
}

function applySession({ user: account, flow: pendingFlow, sessionRemainingMs, pendingPublicActivation: verifying, role: accountRole }) {
  clearTimeout(sessionTimer)
  clearTimeout(pollTimer)
  sessionExpiresAt = account ? Date.now() + sessionRemainingMs : 0
  user.value = account || ''
  role.value = accountRole || 'owner'
  pendingPublicActivation.value = Boolean(verifying)
  if (account) setup.value = false
  flow.value = pendingFlow || null
  if (account) sessionTimer = setTimeout(endSession, sessionRemainingMs)
  if (flow.value) schedule(flow.value.retryAfterMs)
}

function schedule(delay) {
  clearTimeout(pollTimer)
  if (!flow.value) return
  const remaining = flow.value.expires - Date.now()
  if (remaining <= 0) {
    flow.value = null
    error.value = '验证码已过期，请重新发起 GitHub 登录。'
    return
  }
  pollTimer = setTimeout(poll, Math.min(Math.max(1000, delay ?? 1000), remaining))
}

async function poll() {
  if (!flow.value || polling) return
  clearTimeout(pollTimer)
  if (flow.value.expires <= Date.now()) {
    schedule(0)
    return
  }
  polling = true
  try {
    const result = await api('/complete-login', {})
    error.value = result.message || ''
    if (result.user) {
      applySession(result)
      return
    }
    schedule(result.retryAfterMs)
  } catch (failure) {
    if (failure instanceof TypeError || failure.status === 429 || failure.status >= 500) {
      error.value = '后台暂时无法连接，正在等待重试。'
      schedule(3000)
      return
    }
    // A different tab may have completed the same flow just before this request.
    if (failure.status === 401 && await loadSession()) return
    error.value = failure.message
    flow.value = null
  } finally {
    polling = false
  }
}

function checkOnReturn() {
  if (document.visibilityState !== 'visible') return
  if (user.value && Date.now() >= sessionExpiresAt) endSession()
  if (flow.value) void poll()
}

async function copyCode() {
  if (!flow.value) return
  try {
    await navigator.clipboard.writeText(flow.value.userCode)
    copied.value = true
  } catch {
    copied.value = false
  }
}

async function loadSession() {
  try {
    let session = await api('/api/session')
    method.value = session.method || 'github'
    if (method.value === 'cloudflare-access' && window.location.hash.startsWith('#access=')) {
      const proof = window.location.hash.slice('#access='.length)
      window.history.replaceState({}, '', window.location.pathname + window.location.search)
      if (!session.user) {
        await api('/api/access/complete', { proof })
        session = await api('/api/session')
      }
    }
    cloudflareAccess.value = session.access === 'cloudflare'
    setup.value = Boolean(session.setup)
    applySession(session)
    error.value = ''
    return Boolean(session.user)
  } catch (failure) {
    error.value = failure.message
  } finally {
    ready.value = true
  }
}

async function login() {
  error.value = ''
  starting.value = true
  copied.value = false
  try {
    const result = await api('/login', {})
    if (method.value === 'cloudflare-access' && result.url) {
      window.location.assign(result.url)
      return
    }
    applySession(result)
  } catch (failure) {
    error.value = failure.message
  } finally {
    starting.value = false
  }
}

async function logout() {
  error.value = ''
  try {
    await api('/logout', {})
    applySession({})
  } catch (failure) {
    error.value = failure.message
  }
}

function endSession() {
  applySession({})
  error.value = '登录已过期，请重新登录。'
}

async function checkStableUpdate() {
  try {
    const { stable } = await api('/api/updates')
    const candidate = stable?.candidate
    if (user.value) stableUpdate.value = candidate?.comparison === 'ahead' ? candidate.tag : ''
  } catch {
    // The version page shows release-source errors without interrupting other work.
  }
}

watch([user, pendingPublicActivation], ([account, verifying]) => {
  clearInterval(updateTimer)
  stableUpdate.value = ''
  if (!account || verifying || role.value !== 'owner') return
  checkStableUpdate()
  updateTimer = setInterval(checkStableUpdate, 10 * 60 * 1000)
})

onMounted(() => {
  window.addEventListener('popstate', syncLocation)
  window.addEventListener('focus', checkOnReturn)
  window.addEventListener('pageshow', checkOnReturn)
  document.addEventListener('visibilitychange', checkOnReturn)
  loadSession()
})
onUnmounted(() => {
  window.removeEventListener('popstate', syncLocation)
  window.removeEventListener('focus', checkOnReturn)
  window.removeEventListener('pageshow', checkOnReturn)
  document.removeEventListener('visibilitychange', checkOnReturn)
  clearTimeout(pollTimer)
  clearTimeout(sessionTimer)
  clearInterval(updateTimer)
})
</script>

<template>
  <main v-if="!ready || !user || pendingPublicActivation" class="login">
    <t-card class="login-card" :bordered="false">
      <div v-if="!ready" class="loading-area"><t-loading size="large" text="正在连接后台" /></div>
      <div v-else-if="pendingPublicActivation" class="device">
        <h1>公网登录验证通过</h1>
        <p>已验证 Cloudflare Access 和 GitHub 登录。请回到本机后台确认启用公网管理。</p>
        <t-button variant="outline" @click="loadSession">检查启用状态</t-button>
      </div>
      <AuthyLogin v-else-if="method === 'authy'" :setup="setup" @signed-in="applySession" />
      <template v-else-if="method === 'cloudflare-access'">
        <h1>登录 PRBeacon</h1>
        <p class="muted">完成 Cloudflare Access 验证后会自动返回本机后台。</p>
        <t-alert v-if="error" theme="error" :message="error" />
        <t-button :loading="starting" block @click="login">使用 Cloudflare 登录</t-button>
      </template>
      <template v-else>
        <div class="wordmark-icon"  aria-hidden="true"><i></i><i></i><i></i><i></i></div>
        <h1>登录 PRBeacon</h1>
        <t-tag v-if="cloudflareAccess" theme="success" variant="light" class="login-access">Cloudflare Access 验证已通过</t-tag>
        <p class="muted">使用有管理权限的 GitHub 账号登录。</p>
        <t-alert v-if="error" theme="error" :message="error" />
        <div v-if="flow" class="device">
          <span>设备验证码</span>
          <div class="device-code">
            <strong>{{ flow.userCode }}</strong>
            <t-button variant="outline" aria-live="polite" @click="copyCode">{{ copied ? '已复制' : '复制验证码' }}</t-button>
          </div>
          <t-button :href="githubDevice" tag="a" target="_blank" rel="noopener noreferrer" block>在新标签页打开 GitHub</t-button>
          <p class="muted" role="status">等待 GitHub 授权。完成后切回此标签页，后台会自动登录。</p>
        </div>
        <t-button v-else :loading="starting" block @click="login">使用 GitHub 登录</t-button>
      </template>
    </t-card>
  </main>

  <div v-else class="shell">
    <aside class="sidebar">
      <a href="/previews" class="brand" @click="navigate($event, '/previews')">
        <span class="wordmark-icon" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
        <span>PRBeacon</span>
      </a>
      <nav aria-label="管理导航">
        <a v-for="item in availablePages" :key="item.path" :href="item.path" :aria-current="page === item ? 'page' : undefined"
          @click="navigate($event, item.path)">
          <span class="nav-icon" aria-hidden="true">{{ item.icon }}</span>{{ item.title }}
        </a>
      </nav>
      <p class="sidebar-footer"><span class="status-dot"></span>{{ cloudflareAccess ? 'Cloudflare Access' : '本机管理' }}</p>
    </aside>
    <div class="content">
      <header class="topbar">
        <span class="crumb">管理后台 <span aria-hidden="true">/</span> {{ page.title }}</span>
        <div class="account"><strong>{{ user }}</strong><t-button variant="text" @click="logout">退出</t-button></div>
      </header>
      <main class="workspace">
        <t-alert v-if="error" theme="error" :message="error" />
        <t-alert v-if="stableUpdate && location !== '/updates'" theme="info" :message="`正式版 ${stableUpdate} 可更新`">
          <template #operation><a href="/updates" @click="navigate($event, '/updates')">查看版本</a></template>
        </t-alert>
        <component :is="page.component"
          v-bind="page.path === '/projects' ? { accessRole: role, authMethod: method } : ['/settings', '/updates', '/admin-access'].includes(page.path) ? { authMethod: method } : {}"
          @unauthorized="endSession" @navigate="navigate" />
      </main>
    </div>
  </div>
</template>
