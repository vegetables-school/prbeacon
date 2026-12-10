<script setup>
import { computed, ref } from 'vue'
import { api } from './api'

const props = defineProps({ setup: Boolean })
const emit = defineEmits(['signed-in'])
const mode = ref('login')
const fields = ref({ name: '', proof: '', code: '' })
const enrollment = ref(null)
const completed = ref(null)
const busy = ref(false)
const error = ref('')
const modeName = computed(() => props.setup ? 'setup' : mode.value)
const labels = { setup: '首次设置码', invite: '管理员发给你的邀请码', recover: '一次性恢复码' }

function changeMode(next) {
  mode.value = next
  fields.value.proof = ''
  fields.value.code = ''
  enrollment.value = null
  error.value = ''
}

async function submit() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const { name, proof, code } = fields.value
    if (enrollment.value) {
      completed.value = await api('/api/authy/confirm', { ticket: enrollment.value.ticket, code })
      enrollment.value = null
    } else if (modeName.value === 'login') {
      emit('signed-in', await api('/api/authy/login', { name, code }))
    } else {
      enrollment.value = modeName.value === 'recover'
        ? await api('/api/authy/recover', { name, code: proof })
        : await api('/api/authy/enroll', { name, [props.setup ? 'setupCode' : 'invitation']: proof })
      fields.value.proof = ''
    }
  } catch (failure) {
    error.value = failure.message
  } finally {
    fields.value.code = ''
    busy.value = false
  }
}
</script>

<template>
  <template v-if="completed">
    <h1>保存恢复码</h1>
    <p class="muted">恢复码只显示这一次。请保存到安全的位置，每个码只能使用一次。</p>
    <ul class="settings-guide">
      <li v-for="code in completed.recoveryCodes" :key="code"><code>{{ code }}</code></li>
    </ul>
    <t-button block @click="emit('signed-in', completed)">已保存，进入后台</t-button>
  </template>
  <template v-else>
    <h1>{{ props.setup ? '首次设置' : '登录 PRBeacon' }}</h1>
    <p class="muted">{{ props.setup ? '创建本机所有者账号，并绑定 Authy。' : '使用自己的用户名和 Authy 动态码登录。' }}</p>
    <t-alert v-if="error" theme="error" :message="error" />
    <form class="device" @submit.prevent="submit">
      <template v-if="enrollment">
        <p>在 Authy 中添加账号并手动输入下方密钥，然后填写 Authy 显示的六位动态码。</p>
        <p><code>{{ enrollment.secret }}</code></p>
      </template>
      <label v-else class="field">
        <span>用户名</span>
        <t-input v-model="fields.name" autocomplete="username" :disabled="busy" />
      </label>
      <label v-if="enrollment || modeName === 'login'" class="field">
        <span>Authy 动态码</span>
        <t-input v-model="fields.code" inputmode="numeric" autocomplete="one-time-code" :disabled="busy" />
      </label>
      <label v-else class="field">
        <span>{{ labels[modeName] }}</span>
        <t-input v-model="fields.proof" type="password" autocomplete="off" :disabled="busy" />
      </label>
      <t-button type="submit" block :loading="busy"
        :disabled="enrollment ? !fields.code.trim() : !fields.name.trim() || !(modeName === 'login' ? fields.code : fields.proof).trim()">
        {{ enrollment ? '验证并绑定' : modeName === 'login' ? '登录' : '继续绑定' }}
      </t-button>
      <t-button v-if="enrollment" variant="text" :disabled="busy" @click="changeMode(mode)">返回</t-button>
    </form>
    <div v-if="!props.setup && !enrollment" class="settings-actions">
      <t-button v-if="mode !== 'login'" variant="text" @click="changeMode('login')">返回登录</t-button>
      <t-button v-if="mode !== 'invite'" variant="text" @click="changeMode('invite')">接受邀请</t-button>
      <t-button v-if="mode !== 'recover'" variant="text" @click="changeMode('recover')">使用恢复码</t-button>
    </div>
  </template>
</template>
