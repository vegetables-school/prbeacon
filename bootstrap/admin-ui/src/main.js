import { createApp } from 'vue'
import {
  Alert, Button, Card, Dialog, Input, Loading, Tag,
} from 'tdesign-vue-next'
import 'tdesign-vue-next/es/style/index.css'

import App from './App.vue'
import './styles.css'

const app = createApp(App)
for (const component of [
  Alert, Button, Card, Dialog, Input, Loading, Tag,
]) app.use(component)
app.mount('#app')
