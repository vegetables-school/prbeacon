<script setup>
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { api } from './api'
const Previews = defineAsyncComponent(() => import('./pages/Previews.vue'))
const Projects = defineAsyncComponent(() => import('./pages/Projects.vue'))
const ManualSites = defineAsyncComponent(() => import('./pages/ManualSites.vue'))
const Settings = defineAsyncComponent(() => import('./pages/Settings.vue'))
const Updates = defineAsyncComponent(() => import('./pages/Updates.vue'))
const Audit = defineAsyncComponent(() => import('./pages/Audit.vue'))
const pages = [
  { path: '/previews', title: '部署预览', icon: '▦', component: Previews },
  { path: '/projects', title: '项目管理', icon: '▤', component: Projects },
  { path: '/sites', title: '手动站点', icon: '↥', component: ManualSites },
  { path: '/settings', title: '发布配置', icon: '⚙', component: Settings },
  { path: '/audit', title: '操作审计', icon: '♙', component: Audit },
  { path: '/updates', title: '版本更新', icon: '↑', component: Updates },
]

const user = ref('')
const ready = ref(false)
const starting = ref(false)
const error = ref('')
const location = ref(window.location.pathname)
const stableUpdate = ref('')
const page = computed(() => pages.find(({ path }) => path === location.value) ?? pages[0])
let updateTimer
let sessionTimer
let sessionExpiresAt = 0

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

function applySession({ user: account, sessionRemainingMs }) {
  clearTimeout(sessionTimer)
  sessionExpiresAt = account ? Date.now() + sessionRemainingMs : 0
  user.value = account || ''
  if (account) sessionTimer = setTimeout(endSession, sessionRemainingMs)
}

function checkOnReturn() {
  if (document.visibilityState === 'visible' && user.value && Date.now() >= sessionExpiresAt) endSession()
}

async function loadSession() {
  try {
    let session = await api('/api/session')
    if (window.location.hash.startsWith('#access=')) {
      const proof = window.location.hash.slice('#access='.length)
      window.history.replaceState({}, '', window.location.pathname + window.location.search)
      if (!session.user) {
        await api('/api/access/complete', { proof })
        session = await api('/api/session')
      }
    }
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
  try {
    const result = await api('/login', {})
    if (result.url) {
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

watch(user, (account) => {
  clearInterval(updateTimer)
  stableUpdate.value = ''
  if (!account) return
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
  clearTimeout(sessionTimer)
  clearInterval(updateTimer)
})
</script>

<template>
  <main v-if="!ready || !user" class="login">
    <t-card class="login-card" :bordered="false">
      <div v-if="!ready" class="loading-area"><t-loading size="large" text="正在连接后台" /></div>
      <template v-else>
        <h1>登录 PRBeacon</h1>
        <p class="muted">完成 Cloudflare Access 验证后会自动返回本机后台。</p>
        <t-alert v-if="error" theme="error" :message="error" />
        <t-button :loading="starting" block @click="login">使用 Cloudflare 登录</t-button>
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
        <a v-for="item in pages" :key="item.path" :href="item.path" :aria-current="page === item ? 'page' : undefined"
          @click="navigate($event, item.path)">
          <span class="nav-icon" aria-hidden="true">{{ item.icon }}</span>{{ item.title }}
        </a>
      </nav>
      <p class="sidebar-footer"><span class="status-dot"></span>SSH + Cloudflare Access</p>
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
          @unauthorized="endSession" @navigate="navigate" />
      </main>
    </div>
  </div>
</template>
